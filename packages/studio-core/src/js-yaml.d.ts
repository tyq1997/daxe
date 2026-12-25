declare module 'js-yaml' {
  export interface Schema {
    readonly implicit?: unknown[];
    readonly explicit?: unknown[];
  }

  export const FAILSAFE_SCHEMA: Schema;
  export const JSON_SCHEMA: Schema;
  export const CORE_SCHEMA: Schema;
  export const DEFAULT_SCHEMA: Schema;

  export interface LoadOptions {
    filename?: string;
    schema?: Schema;
    json?: boolean;
  }

  export interface DumpOptions {
    indent?: number;
    noArrayIndent?: boolean;
    skipInvalid?: boolean;
    flowLevel?: number;
    sortKeys?: boolean | ((a: string, b: string) => number);
    lineWidth?: number;
    noRefs?: boolean;
    noCompatMode?: boolean;
    condenseFlow?: boolean;
    quotingType?: "'" | '"';
    forceQuotes?: boolean;
    schema?: Schema;
  }

  export class YAMLException extends Error {
    readonly reason?: string;
    readonly mark?: {
      readonly line: number;
      readonly column: number;
      readonly snippet?: string;
    };
  }

  export function load(str: string, opts?: LoadOptions): unknown;
  export function dump(obj: unknown, opts?: DumpOptions): string;
}
