import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable } from 'rxjs';
import type { Request, Response } from 'express';

export const PUBLIC_EDGE_CACHE_TTL_KEY = 'public_edge_cache_ttl';
const DEFAULT_BROWSER_MAX_AGE_SEC = 15;
const DEFAULT_SWR_SEC = 300;

@Injectable()
export class EdgeCacheInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const sMaxAge = this.reflector.getAllAndOverride<number>(
      PUBLIC_EDGE_CACHE_TTL_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (typeof sMaxAge !== 'number' || sMaxAge <= 0) {
      return next.handle();
    }

    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();

    const hasAuthHeader = Boolean(req.headers.authorization);
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const hasAccessCookie = Boolean(cookies?.accessToken);
    const includeInactive =
      (req.query as Record<string, unknown> | undefined)?.includeInactive === 'true';

    if (req.method === 'GET' && !hasAuthHeader && !hasAccessCookie && !includeInactive) {
      res.setHeader(
        'Cache-Control',
        `public, max-age=${DEFAULT_BROWSER_MAX_AGE_SEC}, s-maxage=${sMaxAge}, stale-while-revalidate=${DEFAULT_SWR_SEC}`,
      );
      res.vary('Origin');
    } else {
      res.setHeader('Cache-Control', 'private, no-store');
    }

    return next.handle();
  }
}
