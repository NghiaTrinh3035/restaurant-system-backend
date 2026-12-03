import { Request } from 'express';
import { ICurrentUser } from './current-user.interface';
import { Role } from '@prisma/client';

export interface IJwtPayload {
  sub: string;
  email: string;
  role: Role;
  jti?: string;
  iat?: number;
  exp?: number;
  issuedAtMs?: number;
}

export interface IAuthResult {
  accessToken: string;
  refreshToken: string;
  user: Record<string, unknown>;
}

export interface AuthRequest extends Request {
  user: ICurrentUser
}
