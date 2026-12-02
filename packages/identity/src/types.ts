/** Authenticated identity (AuthN only; AuthZ is separate). Spec ref: §8.1. */
export interface AuthenticatedPrincipal {
  issuer: string;
  subject: string;
  kind: 'human' | 'service' | 'agent' | 'worker';
}

export interface Authenticator {
  readonly mode: 'dev' | 'oidc';
  authenticate(
    headers: Record<string, string | string[] | undefined>,
  ): Promise<AuthenticatedPrincipal>;
}
