/**
 * Route registration adapter — registers the /webdav/* route via api.registerHttpRoute
 * and dispatches incoming requests to the appropriate core WebDAV handlers.
 */
import { type WebDavConfig, webDavRequestLoggingEnabled } from "./config.js";
import type { StorageAdapter, LockManager, HandlerResult } from "../types.js";
import type { OpenClawRequest, OpenClawResponse } from "./http.js";
import { parseOpenClawRequest, sendHandlerResult } from "./http.js";
import { SlidingWindowRateLimiter, isBulkOperation } from "./rateLimiter.js";
import { handleOptions } from "../core/protocol/options.handler.js";
import { handleGet } from "../core/protocol/get.handler.js";
import { handleHead } from "../core/protocol/head.handler.js";
import { handlePropfind, handleProppatch } from "../core/protocol/propfind.handler.js";
import { handlePut } from "../core/protocol/put.handler.js";
import { handleDelete } from "../core/protocol/delete.handler.js";
import { handleMkcol } from "../core/protocol/mkcol.handler.js";
import { handleCopy } from "../core/protocol/copy.handler.js";
import { handleMove } from "../core/protocol/move.handler.js";
import { handleLock } from "../core/protocol/lock.handler.js";
import { handleUnlock } from "../core/protocol/unlock.handler.js";
import {
  extractClientGatewayCredential,
  getAuthorizationHeader,
  loadWebDavAuthExpectation,
  safeEqualSecret,
  WEBDAV_UNAUTHORIZED,
  webDavAuthMisconfigured,
} from "./gatewayWebDavAuth.js";

/** Load full OpenClaw config (same object the gateway uses) for resolving gateway.auth. */
export interface WebDavRouteContext {
  loadOpenClawConfig: () => unknown;
}

/** Minimal OpenClaw plugin API surface needed for route registration */
export interface PluginApi {
  registerHttpRoute(opts: {
    path: string;
    auth: "gateway" | "plugin";
    match?: "exact" | "prefix";
    replaceExisting?: boolean;
    handler: (req: unknown, res: unknown) => Promise<boolean | void> | boolean | void;
  }): void;
  logger: {
    error(message: string, ...args: unknown[]): void;
    info?(message: string, ...args: unknown[]): void;
  };
}

const WRITE_METHODS = new Set(["PUT", "DELETE", "MKCOL", "COPY", "MOVE", "LOCK", "UNLOCK", "PROPPATCH"]);

/** Strip gateway mount prefix so handlers see workspace-relative paths. */
export function stripHttpMountPath(pathname: string, mount: string): string {
  const base = mount.length > 1 && mount.endsWith("/") ? mount.slice(0, -1) : mount;
  if (pathname === base) {
    return "/";
  }
  if (pathname.startsWith(`${base}/`)) {
    const rest = pathname.slice(base.length);
    return rest.length > 0 ? rest : "/";
  }
  return pathname;
}

const METHOD_NOT_ALLOWED: HandlerResult = {
  status: 405,
  headers: {
    Allow: "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, COPY, MOVE, PROPFIND, LOCK, UNLOCK",
  },
  body: undefined,
};

const READ_ONLY_RESPONSE: HandlerResult = {
  status: 405,
  headers: {
    Allow: "OPTIONS, GET, HEAD, PROPFIND",
  },
  body: "Method not allowed: server is in read-only mode",
};

/**
 * Register the /webdav/* route with OpenClaw.
 * Dispatches requests to core WebDAV handlers based on HTTP method.
 */
export function registerWebDavRoutes(
  api: PluginApi,
  config: WebDavConfig,
  storage: StorageAdapter,
  lockManager: LockManager,
  routeContext: WebDavRouteContext,
): void {
  const mount = config.httpMountPath;
  const handlerOpts = {
    workspaceDir: config.rootPath,
    serverHost: undefined as string | undefined,
    lockManager,
    routePrefix: mount,
  };

  const maxUploadBytes = config.maxUploadSizeMb * 1024 * 1024;
  const rateLimiter = new SlidingWindowRateLimiter(config.rateLimitPerIp);

  api.registerHttpRoute({
    path: mount,
    auth: "plugin",
    match: "prefix",
    replaceExisting: true,
    handler: async (req: unknown, res: unknown): Promise<boolean> => {
      const typedReq = req as OpenClawRequest;
      const typedRes = res as OpenClawResponse;

      if (webDavRequestLoggingEnabled(config.logging)) {
        const pathname = new URL(typedReq.url ?? "/", "http://localhost").pathname;
        api.logger.info?.(`[webdav] ${typedReq.method ?? "?"} ${pathname}`);
      }

      let result: HandlerResult;

      try {
        const rawMethod = (typedReq.method ?? "GET").toUpperCase();
        if (rawMethod !== "OPTIONS") {
          const expectation = await loadWebDavAuthExpectation(routeContext.loadOpenClawConfig());
          if (expectation.kind === "misconfigured") {
            result = webDavAuthMisconfigured(expectation.detail);
            await sendHandlerResult(typedRes, result);
            return true;
          }
          if (expectation.kind === "secret") {
            const cred = extractClientGatewayCredential(getAuthorizationHeader(typedReq));
            if (!cred || !safeEqualSecret(cred, expectation.value)) {
              result = WEBDAV_UNAUTHORIZED;
              await sendHandlerResult(typedRes, result);
              return true;
            }
          }
        }

        const rawReq = await parseOpenClawRequest(typedReq);
        const strippedPath = stripHttpMountPath(rawReq.path, mount);
        const parsedReq = { ...rawReq, path: strippedPath };
        const method = parsedReq.method;

        // Rate limiting — bulk operations count as a single request
        if (config.rateLimitPerIp.enabled && !isBulkOperation(method, parsedReq.headers)) {
          const clientIp =
            (parsedReq.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ??
            (parsedReq.headers["x-real-ip"] as string) ??
            "unknown";
          const rateResult = rateLimiter.check(clientIp);
          if (!rateResult.allowed) {
            result = {
              status: 429,
              headers: {
                "Retry-After": String(rateResult.retryAfter ?? 1),
                "Content-Type": "text/plain",
              },
              body: "Too Many Requests",
            };
            await sendHandlerResult(typedRes, result);
            return true;
          }
        }

        // Read-only mode: block all write methods
        if (config.readOnly && WRITE_METHODS.has(method)) {
          result = READ_ONLY_RESPONSE;
        } else if (method === "PUT" && !config.readOnly) {
          // Enforce upload size limit
          const contentLength = parseInt(
            (parsedReq.headers["content-length"] as string) ?? "0",
            10,
          );
          if (!isNaN(contentLength) && contentLength > maxUploadBytes) {
            result = {
              status: 413,
              headers: { "Content-Type": "text/plain" },
              body: `Upload too large: max ${config.maxUploadSizeMb}MB`,
            };
          } else {
            result = await handlePut(parsedReq, storage, handlerOpts);
          }
        } else {
          result = await dispatch(parsedReq.method, parsedReq, storage, lockManager, handlerOpts);
        }
      } catch (err) {
        api.logger.error("WebDAV handler error", err);
        result = { status: 500, headers: {}, body: "Internal Server Error" };
      }

      await sendHandlerResult(typedRes, result);
      return true;
    },
  });
}

async function dispatch(
  method: string,
  parsedReq: import("../types.js").ParsedRequest,
  storage: StorageAdapter,
  lockManager: LockManager,
  handlerOpts: {
    workspaceDir: string;
    serverHost?: string;
    lockManager: LockManager;
    routePrefix?: string;
  },
): Promise<HandlerResult> {
  switch (method) {
    case "OPTIONS":
      return handleOptions(parsedReq);
    case "GET":
      return handleGet(parsedReq, storage, handlerOpts);
    case "HEAD":
      return handleHead(parsedReq, storage, handlerOpts);
    case "PROPFIND":
      return handlePropfind(parsedReq, storage, handlerOpts);
    case "PROPPATCH":
      return handleProppatch(parsedReq);
    case "PUT":
      return handlePut(parsedReq, storage, handlerOpts);
    case "DELETE":
      return handleDelete(parsedReq, storage, handlerOpts);
    case "MKCOL":
      return handleMkcol(parsedReq, storage, handlerOpts);
    case "COPY":
      return handleCopy(parsedReq, storage, handlerOpts);
    case "MOVE":
      return handleMove(parsedReq, storage, handlerOpts);
    case "LOCK":
      return handleLock(parsedReq, lockManager, handlerOpts);
    case "UNLOCK":
      return handleUnlock(parsedReq, lockManager, handlerOpts);
    default:
      return METHOD_NOT_ALLOWED;
  }
}
