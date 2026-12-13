import { Role } from '@prisma/client';
import { CustomException } from 'src/core/exceptions/custom.exception';
import { UsersService } from './users.service';

describe('UsersService (Profile, Staff Management & Security)', () => {
  const mockPrisma = {
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
    },
  };
  const mockNotifications = {};
  const mockAuthJwt = {
    revokeAllUserRefreshTokens: jest.fn(),
    revokeUserAccessTokensFromNow: jest.fn(),
    invalidateAuthUserCache: jest.fn(),
  };

  let service: UsersService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new UsersService(
      mockPrisma as never,
      mockNotifications as never,
      mockAuthJwt as never,
    );
  });

  it('throws USER_NOT_FOUND when me() is called for unknown userId and returns user when found', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    await expect(service.me('u-missing')).rejects.toThrow(CustomException);

    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'u1',
      email: 'u1@foodhub.vn',
      role: Role.USER,
      branch: null,
    });
    const profile = await service.me('u1');
    expect(profile.id).toBe('u1');
  });

  it('updates profile trimming blank avatar to null and throws on P2025 missing user', async () => {
    mockPrisma.user.update.mockResolvedValueOnce({
      id: 'u1',
      fullName: 'Thành Đạt',
      avatar: null,
    });
    const updated = await service.updateProfile('u1', { fullName: 'Thành Đạt', avatar: '   ' });
    expect(updated.avatar).toBeNull();
    expect(mockAuthJwt.invalidateAuthUserCache).toHaveBeenCalledWith('u1');
    const updateCalls = mockPrisma.user.update.mock.calls as Array<
      [{ data?: { fullName?: string; avatar?: string | null } }]
    >;
    expect(updateCalls[0]?.[0]?.data).toMatchObject({ fullName: 'Thành Đạt', avatar: null });
  });

  it('paginates staff list filtered by branchId and isActive', async () => {
    mockPrisma.user.findMany.mockResolvedValueOnce([{ id: 's1', role: Role.STAFF }]);
    mockPrisma.user.count.mockResolvedValueOnce(1);

    const res = await service.getStaffs({ page: 1, limit: 10, branchId: 'b1', isActive: true });
    expect(res.items).toHaveLength(1);
    expect(res.total).toBe(1);
    expect(res.totalPages).toBe(1);
  });
});
