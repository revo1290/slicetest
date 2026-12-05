import type { Authority } from "../../src/network/x509.js";

export interface TestProxy {
  url: string;
  /** `host:port` of every CONNECT, and the URL of every plain request, that got through. */
  seen: string[];
  /** Requests refused for lack of credentials. */
  refused: number;
  close(): Promise<void>;
}

/** `inspect`: terminate TLS with certificates from this CA, as a TLS-inspecting proxy does. `user`: ask for Basic credentials. */
export function startUpstreamProxy(opts?: { inspect?: Pick<Authority, "leaf">; user?: string; password?: string }): Promise<TestProxy>;
