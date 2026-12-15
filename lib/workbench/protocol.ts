import type { Comparison } from './diff.ts';
import type { DocumentData, Source } from './document.ts';
import type { Match } from './search.ts';
import type { JsonLocation } from './json-path.ts';
import type { ReplacementResult } from './replacement.ts';
import type { MessageSchema } from '../i18n/workbench.ts';

export type Transform = 'format' | 'minify' | 'escape' | 'unescape';

export interface Position {
  index: number;
  match: Match & { path?: string };
}

export interface SearchResult {
  total: number;
  position?: Position;
}

export type ErrorCode = keyof MessageSchema['errors'];

export interface Failure {
  code: ErrorCode;
  params?: Record<string, number>;
  offset?: number;
  line?: number;
  column?: number;
  side?: 'left' | 'right';
}

interface Commands {
  import: { request: { source: Source; maxBytes?: number }; result: DocumentData };
  transform: { request: { operation: Transform; source: Source }; result: DocumentData };
  compare: { request: { left: Source; right: Source }; result: Comparison };
  export: { request: { source: Source }; result: Blob };
  search: { request: { source: Source; query: string; caseSensitive: boolean; regex: boolean; offset?: number }; result: SearchResult };
  jsonPath: { request: { source: Source; query: string; after?: Position }; result: SearchResult };
  jsonNode: { request: { source: Source; offset: number }; result: JsonLocation };
  position: { request: { index: number }; result: Position };
  replace: { request: { value: string; index?: number }; result: ReplacementResult };
}

export type Command = keyof Commands;
export type Payload<K extends Command> = Commands[K]['request'];
export type Result<K extends Command> = Commands[K]['result'];
export type Request = { [K in Command]: Payload<K> & { type: K; id: number } }[Command];
export type Response = { id: number } & ({ result: Result<Command> } | { error: Failure });
