import { FormatRegistry, Type, type Static } from '@sinclair/typebox';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
if (!FormatRegistry.Has('uuid')) FormatRegistry.Set('uuid', (v) => UUID_RE.test(v));
if (!FormatRegistry.Has('date-time')) {
  FormatRegistry.Set('date-time', (v) => DATE_TIME_RE.test(v) && !Number.isNaN(Date.parse(v)));
}

export const Uuid = Type.String({
  format: 'uuid',
  pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
});
/** Artifact reference `artifact:<versionId>[@n]`. A reference never grants access (spec §6.3, §8.2). */
export const ArtifactRef = Type.String({
  pattern:
    '^artifact:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(@[0-9]+)?$',
});
/** Claim reference `claim:<uuid>`. */
export const ClaimRef = Type.String({
  pattern: '^claim:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
});
export const IsoDateTime = Type.String({ format: 'date-time', maxLength: 40 });
export const Sha256Hex = Type.String({ pattern: '^[0-9a-f]{64}$' });
export const Identifier = Type.String({
  minLength: 1,
  maxLength: 200,
  pattern: '^[A-Za-z0-9._:/@-]+$',
});

export const Classification = Type.Union(
  [
    Type.Literal('public'),
    Type.Literal('internal'),
    Type.Literal('confidential'),
    Type.Literal('restricted'),
  ],
  { $id: 'Classification' },
);
export type Classification = Static<typeof Classification>;
export const CLASSIFICATION_RANK: Record<Classification, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

export const RiskClass = Type.Union(
  [Type.Literal('low'), Type.Literal('medium'), Type.Literal('high'), Type.Literal('critical')],
  { $id: 'RiskClass' },
);
export type RiskClass = Static<typeof RiskClass>;

export const VerificationZone = Type.Union(
  [
    Type.Literal('A_EXECUTION'),
    Type.Literal('B_BLIND'),
    Type.Literal('C_ADVERSARIAL'),
    Type.Literal('D_ARBITRATION'),
  ],
  { $id: 'VerificationZone' },
);
export type VerificationZone = Static<typeof VerificationZone>;
