export interface ValidatedOAuthMetadata {
  issuer?: string;
  authorization_endpoint: string;
  web_authorization_endpoint?: string;
  token_endpoint: string;
  registration_endpoint?: string;
  client_id_metadata_document_supported?: boolean;
  [key: string]: unknown;
}
export interface WebAuthorizationStart {
  state: string;
  authorize_url: string;
  user_code: string | null;
  code_verifier: string | null;
  expires_in: number;
  bound: boolean;
}
export interface BrowserLaunch {
  command: string;
  args: string[];
  options: { detached: boolean; stdio: "ignore"; windowsHide?: boolean };
}
export function sameOriginUrl(value: unknown, workerUrl: string, name: string): string;
export function validateOAuthMetadata(metadata: unknown, workerUrl: string): ValidatedOAuthMetadata;
export function createPkcePair(): { verifier: string; challenge: string };
export function beginWebAuthorization(options: {
  metadata: ValidatedOAuthMetadata;
  workerUrl: string;
  clientId: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<WebAuthorizationStart>;
export function isUserCode(value: unknown): value is string;
export function browserLaunchCommand(url: string, plat?: string, env?: Record<string, string | undefined>): BrowserLaunch;
export function openBrowser(url: string, options?: {
  spawnImpl?: (command: string, args: string[], options: object) => unknown;
  plat?: string;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}): boolean;
