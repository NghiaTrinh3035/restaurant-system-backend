import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { WsException } from '@nestjs/websockets';
import { Role } from '@prisma/client';
import { RolesGuard } from './roles.guard';
import { assertBranchAccess, resolveScopedBranchId } from '../helpers/branch-access.helper';
import { WsJwtGuard } from '../../security/jwt/ws-jwt.guard';
import { PasswordService } from '../../security/password/password.service';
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
      isAccessTokenRevoked: jest.fn(),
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
      mockAuthJwtService.isAccessTokenRevoked.mockResolvedValueOnce(true);

      await expect(
        guard.canActivate(createWsContext({ auth: { token: 'Bearer valid-jwt' }, headers: {} })),
      ).rejects.toThrow(WsException);

      mockAuthJwtService.isAccessTokenRevoked.mockResolvedValueOnce(false);
      mockPrisma.user.findUnique.mockResolvedValueOnce({ id: 'u1', isActive: false });
      await expect(
        guard.canActivate(createWsContext({ headers: { authorization: 'Bearer valid-jwt' } })),
      ).rejects.toThrow(WsException);
    });

    it('attaches authenticated active user to socket.data on valid token', async () => {
      const guard = new WsJwtGuard(mockAuthJwtService as never, mockPrisma as never);
      const clientData: Record<string, unknown> = {};
      mockAuthJwtService.verifyAccessToken.mockReturnValue({ sub: 'u1' });
      mockAuthJwtService.isAccessTokenRevoked.mockResolvedValue(false);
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
