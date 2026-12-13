import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { WsException } from '@nestjs/websockets';
import { Role } from '@prisma/client';
import { of } from 'rxjs';
import { RolesGuard } from './roles.guard';
import { assertBranchAccess, resolveScopedBranchId } from '../helpers/branch-access.helper';
import { AuthJwtService } from '../../security/jwt/auth-jwt.service';
import { WsJwtGuard } from '../../security/jwt/ws-jwt.guard';
import { PasswordService } from '../../security/password/password.service';
import { EdgeCacheInterceptor } from '../interceptors/edge-cache.interceptor';
import type { ICurrentUser } from '../interfaces/current-user.interface';

describe('Security Guards, RBAC, IDOR Protection & Password Suite', () => {
  describe('RolesGuard', () => {
    const mockReflector = {
      getAllAndOverride: jest.fn(),
    } as unknown as jest.Mocked<Reflector>;

    const createHttpContext = (user?: { role?: Role }): ExecutionContext =>
      ({
        getHandler: jest.fn(),
        getClass: jest.fn(),
        switchToHttp: () => ({
          getRequest: () => ({ user }),
        }),
      }) as unknown as ExecutionContext;

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('allows access when no @Roles metadata is attached', () => {
      mockReflector.getAllAndOverride.mockReturnValue(undefined);
      const guard = new RolesGuard(mockReflector);
      expect(guard.canActivate(createHttpContext())).toBe(true);
    });

    it('throws ForbiddenException when user or role is missing', () => {
      mockReflector.getAllAndOverride.mockReturnValue([Role.ADMIN]);
      const guard = new RolesGuard(mockReflector);
      expect(() => guard.canActivate(createHttpContext(undefined))).toThrow(ForbiddenException);
    });

    it('rejects insufficient role and permits matching role', () => {
      mockReflector.getAllAndOverride.mockReturnValue([Role.ADMIN, Role.STAFF]);
      const guard = new RolesGuard(mockReflector);
      expect(() => guard.canActivate(createHttpContext({ role: Role.USER }))).toThrow(
        ForbiddenException,
      );
      expect(guard.canActivate(createHttpContext({ role: Role.STAFF }))).toBe(true);
    });
  });

  describe('Branch Access IDOR Protection', () => {
    const adminUser = { id: 'a1', email: 'a@test.com', role: Role.ADMIN } as ICurrentUser;
    const staffBranch1 = {
      id: 's1',
      email: 's1@test.com',
      role: Role.STAFF,
      branchId: 'branch-1',
    } as ICurrentUser;
    const kitchenUnassigned = {
      id: 'k1',
      email: 'k1@test.com',
      role: Role.KITCHEN,
      branchId: null,
    } as ICurrentUser;

    it('allows ADMIN across any branch and restricts STAFF/KITCHEN to own branchId', () => {
      expect(() => assertBranchAccess(adminUser, 'branch-2')).not.toThrow();
      expect(() => assertBranchAccess(staffBranch1, 'branch-1')).not.toThrow();
      expect(() => assertBranchAccess(staffBranch1, 'branch-2')).toThrow(ForbiddenException);
      expect(() => assertBranchAccess(kitchenUnassigned, 'branch-1')).toThrow(ForbiddenException);
    });

    it('forces scoped branchId for STAFF/KITCHEN even when query specifies another branch', () => {
      expect(resolveScopedBranchId(adminUser, 'branch-99')).toBe('branch-99');
      expect(resolveScopedBranchId(staffBranch1, 'branch-99')).toBe('branch-1');
      expect(() => resolveScopedBranchId(kitchenUnassigned, 'branch-1')).toThrow(
        ForbiddenException,
      );
    });
  });

  describe('WsJwtGuard', () => {
    const mockAuthJwtService = {
      verifyAccessToken: jest.fn(),
      resolveActiveUser: jest.fn(),
    };
    const mockPrisma = {
      user: {
        findUnique: jest.fn(),
      },
    };

    const createWsContext = (handshake: Record<string, unknown>, data: Record<string, unknown> = {}) =>
      ({
        switchToWs: () => ({
          getClient: () => ({ handshake, data }),
        }),
      }) as unknown as ExecutionContext;

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('rejects WebSocket connection without token', async () => {
      const guard = new WsJwtGuard(mockAuthJwtService as never, mockPrisma as never);
      await expect(guard.canActivate(createWsContext({ auth: {}, headers: {} }))).rejects.toThrow(
        WsException,
      );
    });

    it('rejects revoked token or locked/inactive user account', async () => {
      const guard = new WsJwtGuard(mockAuthJwtService as never, mockPrisma as never);
      mockAuthJwtService.verifyAccessToken.mockReturnValue({ sub: 'u1' });
      mockAuthJwtService.resolveActiveUser.mockResolvedValueOnce(null);

      await expect(
        guard.canActivate(createWsContext({ auth: { token: 'Bearer valid-jwt' }, headers: {} })),
      ).rejects.toThrow(WsException);

      mockAuthJwtService.resolveActiveUser.mockResolvedValueOnce(null);
      await expect(
        guard.canActivate(createWsContext({ headers: { authorization: 'Bearer valid-jwt' } })),
      ).rejects.toThrow(WsException);
    });

    it('attaches authenticated active user to socket.data on valid token', async () => {
      const guard = new WsJwtGuard(mockAuthJwtService as never, mockPrisma as never);
      const clientData: Record<string, unknown> = {};
      mockAuthJwtService.verifyAccessToken.mockReturnValue({ sub: 'u1' });
      mockAuthJwtService.resolveActiveUser.mockImplementation(
        async (_payload: unknown, loader: (id: string) => Promise<unknown>) => loader('u1'),
      );
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        email: 'user@foodhub.vn',
        role: Role.USER,
        branchId: null,
        isActive: true,
      });

      const ok = await guard.canActivate(
        createWsContext({ auth: { token: 'jwt-123' }, headers: {} }, clientData),
      );
      expect(ok).toBe(true);
      expect(clientData.user).toEqual(expect.objectContaining({ id: 'u1', role: Role.USER }));
    });
  });

  describe('AuthJwtService user snapshot cache & revocation', () => {
    it('returns cached user from Redis on hit without querying DB and invalidates on revoke', async () => {
      const mockRedis = {
        exists: jest.fn().mockResolvedValue(0),
        get: jest.fn(),
        set: jest.fn().mockResolvedValue('OK'),
        del: jest.fn().mockResolvedValue(1),
      };
      const service = new AuthJwtService(
        new JwtService(),
        { getOrThrow: jest.fn().mockReturnValue('15m') } as unknown as ConfigService,
        mockRedis as never,
      );
      const loader = jest.fn().mockResolvedValue({
        id: 'u1',
        email: 'u1@foodhub.vn',
        role: Role.USER,
        branchId: null,
        isActive: true,
      });

      mockRedis.get.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      const first = await service.resolveActiveUser({ sub: 'u1', email: 'u1@foodhub.vn', role: Role.USER, jti: 'j1' }, loader);
      expect(first?.id).toBe('u1');
      expect(loader).toHaveBeenCalledTimes(1);
      expect(mockRedis.set).toHaveBeenCalledWith('auth:user:u1', expect.any(String), 'EX', 60);

      mockRedis.get.mockResolvedValueOnce(null).mockResolvedValueOnce(JSON.stringify(first));
      const second = await service.resolveActiveUser({ sub: 'u1', email: 'u1@foodhub.vn', role: Role.USER, jti: 'j1' }, loader);
      expect(second?.email).toBe('u1@foodhub.vn');
      expect(loader).toHaveBeenCalledTimes(1);

      await service.revokeUserAccessTokensFromNow('u1');
      expect(mockRedis.del).toHaveBeenCalledWith('auth:user:u1');
    });
  });

  describe('EdgeCacheInterceptor', () => {
    it('sets public s-maxage Cache-Control for anonymous GET and no-store for authenticated GET', () => {
      const interceptor = new EdgeCacheInterceptor({
        getAllAndOverride: jest.fn().mockReturnValue(60),
      } as unknown as Reflector);

      const resAnon = { setHeader: jest.fn(), vary: jest.fn() };
      interceptor.intercept(
        {
          getHandler: jest.fn(),
          getClass: jest.fn(),
          switchToHttp: () => ({
            getRequest: () => ({ method: 'GET', headers: {}, cookies: {}, query: {} }),
            getResponse: () => resAnon,
          }),
        } as unknown as ExecutionContext,
        { handle: () => of('ok') },
      );
      expect(resAnon.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'public, max-age=15, s-maxage=60, stale-while-revalidate=300',
      );
      expect(resAnon.vary).toHaveBeenCalledWith('Origin');

      const resAuth = { setHeader: jest.fn(), vary: jest.fn() };
      interceptor.intercept(
        {
          getHandler: jest.fn(),
          getClass: jest.fn(),
          switchToHttp: () => ({
            getRequest: () => ({ method: 'GET', headers: { authorization: 'Bearer x' }, cookies: {}, query: {} }),
            getResponse: () => resAuth,
          }),
        } as unknown as ExecutionContext,
        { handle: () => of('ok') },
      );
      expect(resAuth.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    });
  });

  describe('PasswordService (bcrypt)', () => {
    it('hashes password securely and distinguishes right vs wrong password', async () => {
      const service = new PasswordService();
      const hash = await service.hashPassword('FoodHub@2026');
      expect(hash).not.toBe('FoodHub@2026');
      expect(await service.verifyPassword('FoodHub@2026', hash)).toBe(true);
      expect(await service.verifyPassword('WrongPass', hash)).toBe(false);
    });
  });
});
