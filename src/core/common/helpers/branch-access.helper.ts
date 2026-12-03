import { ForbiddenException } from '@nestjs/common';
import { Role } from '@prisma/client';
import type { ICurrentUser } from '../interfaces/current-user.interface';

/**
 * Kiểm tra quyền thao tác dữ liệu theo chi nhánh theo nguyên tắc fail-closed:
 * STAFF hoặc KITCHEN chưa được gán branchId hoặc khác branchId đều bị từ chối.
 */
export function assertBranchAccess(
  user: ICurrentUser | undefined,
  targetBranchId: string,
  message = 'Bạn không có quyền truy cập hoặc thao tác dữ liệu của chi nhánh này.',
): void {
  if (!user) return;
  if (user.role === Role.STAFF || user.role === Role.KITCHEN) {
    if (!user.branchId || user.branchId !== targetBranchId) {
      throw new ForbiddenException(message);
    }
  }
}

/**
 * Chuẩn hóa branchId truy vấn theo vai trò: STAFF/KITCHEN luôn bị khóa về chi nhánh của mình.
 */
export function resolveScopedBranchId(
  user: ICurrentUser | undefined,
  requestedBranchId?: string,
  missingBranchMessage = 'Tài khoản nhân sự chưa được gán chi nhánh làm việc.',
): string | undefined {
  if (user && (user.role === Role.STAFF || user.role === Role.KITCHEN)) {
    if (!user.branchId) {
      throw new ForbiddenException(missingBranchMessage);
    }
    return user.branchId;
  }
  return requestedBranchId;
}
