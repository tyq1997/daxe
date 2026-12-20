/**
 */
import { createHash } from 'node:crypto';
import {
  CODEX_LOGIN_CONTRACT_VERSION,
  CODEX_LOGIN_SCHEMA,
  CODEX_LOGIN_SCHEMA_V1,
  CODEX_PREREQUISITE_SCHEMA,
  REQUIRED_EVIDENCE,
} from './tan-11030-eval.mjs';

export const WINDOW = { startedAt: '2026-12-06T10:00:00.000Z', capturedAt: '2026-12-06T10:02:00.000Z' };
export const NOW = '2026-12-06T10:01:00.000Z';
export const OLD = '2026-12-05T10:00:00.000Z';
export const PARENT_RUN = 'PARENT-RUN-1';
export const PARENT_MARKER = 'TAN11030-TEST-MARKER';
export const MARKER_DIGEST = createHash('sha256').update(PARENT_MARKER).digest('hex');
export const CODEX_ISOLATED_HOME_DIGEST = createHash('sha256').update('tan11030-isolated-codex-home').digest('hex');
export const CODEX_DEDICATED_HOME_DIGEST = createHash('sha256').update('tan11030-dedicated-test-home').digest('hex');
export const CODEX_RUN_ID = 'tan11030-parent-run-1129';
const PROBE_CLI = 'PATH:codex.cmd';
const PROBE_COMMAND_PREFIX = ['codex.cmd'];
const PROBE_COMMAND = [...PROBE_COMMAND_PREFIX, 'login', 'status'];
const PROBE_CAPTURED_AT = '2026-12-06T09:59:30.000Z';
const RUN_STARTED_AT = '2026-12-06T09:59:00.000Z';
const RUN_COMPLETED_AT = '2026-12-06T10:02:30.000Z';

export function codexProbe(label, codexHomeDigest, overrides = {}) {
  return {
    label,
    status: 'pass',
    loggedIn: true,
    cli: PROBE_CLI,
    cliCommand: PROBE_COMMAND_PREFIX[0],
    cliArgs: [],
    command: PROBE_COMMAND,
    subcommand: ['login', 'status'],
    timedOut: false,
    spawnError: null,
    exitCode: 0,
    stdout: 'logged in using device code',
    stderr: '',
    capturedAt: PROBE_CAPTURED_AT,
    codexHomeDigest,
    ...overrides,
  };
}

export function codexLoginEvidence(overrides = {}) {
  return {
    schema: CODEX_LOGIN_SCHEMA,
    contractVersion: CODEX_LOGIN_CONTRACT_VERSION,
    status: 'pass',
    identity: 'dedicated-test-home',
    reason: null,
    isolatedCodexHomeDigest: CODEX_ISOLATED_HOME_DIGEST,
    dedicatedTestHomeDigest: CODEX_DEDICATED_HOME_DIGEST,
    probes: [
      codexProbe('dedicated-test-home', CODEX_DEDICATED_HOME_DIGEST),
      codexProbe('isolated-codex-home', CODEX_ISOLATED_HOME_DIGEST),
    ],
    prerequisite: {
      schema: CODEX_PREREQUISITE_SCHEMA,
      runId: CODEX_RUN_ID,
      window: { startedAt: RUN_STARTED_AT, capturedAt: '2026-12-06T10:00:00.000Z' },
      order: ['dedicated-test-home', 'isolated-codex-home'],
    },
    ...overrides,
  };
}

export function codexRawEvidence({ login = codexLoginEvidence(), crossOutcome = 'denied' } = {}) {
  return {
    login,
    run: { exitCode: 0, timedOut: false, sessionId: 'cx-session', upstreamError: [] },
    audits: [
      {
        id: 'cx-a', createdAt: NOW, credentialId: 'cred-1', tool: 'get_issue',
        teamId: 'team-a', outcome: 'allowed', errorCode: '', detail: { id: 'i-a' },
      },
      {
        id: 'cx-b', createdAt: NOW, credentialId: 'cred-1', tool: 'get_issue',
        teamId: 'team-b', outcome: crossOutcome,
        errorCode: crossOutcome === 'denied' ? 'FORBIDDEN' : '', detail: { id: 'i-b' },
      },
    ],
    comments: [{ id: 'cx-c1', body: 'CX-MARKER', createdAt: NOW }],
    window: WINDOW,
  };
}

export function codexEvidenceFixture(options = {}) {
  const { login, crossOutcome } = options;
  const contractVersion = Object.hasOwn(options, 'contractVersion')
    ? options.contractVersion : CODEX_LOGIN_CONTRACT_VERSION;
  return fullEvidence({
    contractVersion,
    runId: CODEX_RUN_ID,
    runStartedAt: RUN_STARTED_AT,
    completedAt: RUN_COMPLETED_AT,
    raw: {
      ids: {
        teamA: 'team-a', teamB: 'team-b', codexIssue: 'i-a', otherIssue: 'i-b',
        codexCredentialId: 'cred-1', codexMarker: 'CX-MARKER',
        codexHomeDigest: CODEX_ISOLATED_HOME_DIGEST,
      },
      codex: codexRawEvidence({ login, crossOutcome }),
    },
  });
}

/** 旧摘要格式只识别、不升格：严格验收始终未验，避免无版本原件被当成当前授权证据。 */
export function legacyCodexEvidence() {
  return codexEvidenceFixture({
    contractVersion: undefined,
    login: {
      schema: CODEX_LOGIN_SCHEMA_V1, contractVersion: 1, status: 'pass',
      identity: 'dedicated-test-home', reason: '旧摘要格式', probes: undefined,
    },
  });
}

const passChecks = (ids) => Object.fromEntries(ids.map((id) => [id, { status: 'pass' }]));

export function fullEvidence(overrides = {}) {
  return {
    platforms: {
      DeepSeekHarness: { checks: passChecks(REQUIRED_EVIDENCE.platforms.DeepSeekHarness) },
      WorkBuddy: { checks: passChecks(REQUIRED_EVIDENCE.platforms.WorkBuddy) },
      Codex: { checks: passChecks(REQUIRED_EVIDENCE.platforms.Codex) },
    },
    dispatch: { checks: passChecks(REQUIRED_EVIDENCE.dispatch) },
    memory: { configured: true, acceptance: { status: 'pass' } },
    unverified: [],
    ...overrides,
  };
}
