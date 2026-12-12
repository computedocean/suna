/**
 * Normalizers: turn each provider source into a uniform NormalizedAction[].
 *
 * Pure transforms over an already-fetched spec/doc/tool-list — no network, no
 * deps — so they're fully unit-testable. Fetching (URL → doc, MCP listTools)
 * lives in the sync layer; these just normalize. Risk is derived from the
 * source's own semantics, the connector.sh insight (see connector-reference.md §4).
 */
import type {
  ActionBinding,
  ComposioToolLike,
  HttpRouteSpec,
  McpToolLike,
  NormalizedAction,
  Risk,
} from './types';
import { unannotatedActionRisk } from './action-risk';
import { withKortixComposioTools } from './composio-youtube-upload';
export { normalizePostmanCollection } from './postman-normalize';

/* ─── shared helpers ─────────────────────────────────────────────────────── */

/** HTTP method → risk. GET/HEAD/OPTIONS read; DELETE destructive; rest write. */
function riskForMethod(method: string): Risk {
  const m = method.toLowerCase();
  if (m === 'get' || m === 'head' || m === 'options') return 'read';
  if (m === 'delete') return 'destructive';
  return 'write';
}

/** Turn an arbitrary string into a safe dotted path segment. */
function seg(s: string): string {
  return s
    .replace(/\{([^}]+)\}/g, '$1') // {id} → id
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .toLowerCase();
}

function dedupePaths(actions: NormalizedAction[]): NormalizedAction[] {
  const seen = new Map<string, number>();
  for (const a of actions) {
    const n = seen.get(a.path) ?? 0;
    if (n > 0) a.path = `${a.path}_${n + 1}`;
    seen.set(a.path, n + 1);
  }
  return actions;
}

/* ─── OpenAPI ────────────────────────────────────────────────────────────── */

const OPENAPI_METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'] as const;

/**
 * Normalize an OpenAPI 3 document (already parsed from JSON/YAML). Resolves
 * local `#/components/...` $refs (cycle-guarded). Each operation → one action.
 */
export function normalizeOpenApi(doc: any): NormalizedAction[] {
  if (!doc || typeof doc !== 'object' || !doc.paths) return [];
  const server = firstServerUrl(doc);
  const actions: NormalizedAction[] = [];
  const derefContext: DerefContext = { refs: new Map(), objects: new WeakMap(), bounded: new WeakMap() };

  for (const [pathTemplate, pathItem] of Object.entries(doc.paths as Record<string, any>)) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    const pathLevelParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];

    for (const method of OPENAPI_METHODS) {
      const op = (pathItem as any)[method];
      if (!op || typeof op !== 'object') continue;

      const relPath = op.operationId
        ? seg(String(op.operationId))
        : [seg(pathTemplate) || 'root', method].filter(Boolean).join('.');

      const params = [...pathLevelParams, ...(Array.isArray(op.parameters) ? op.parameters : [])]
        .map((p) => deref(doc, p, new Set(), derefContext))
        .filter((p) => p && typeof p === 'object');

      const inputSchema = buildOpenApiInput(doc, params, op.requestBody, derefContext);
      const outputSchema = buildOpenApiOutput(doc, op.responses, derefContext);

      const bodyMediaType = requestMediaType(deref(doc, op.requestBody, new Set(), derefContext));
      const binding: ActionBinding = {
        kind: 'openapi',
        method: method.toUpperCase(),
        path: pathTemplate,
        server,
        // JSON is the executor default; record only a type that differs.
        ...(bodyMediaType && bodyMediaType !== 'application/json' ? { bodyMediaType } : {}),
      };
      actions.push({
        path: relPath || `${method}`,
        name: op.summary ? String(op.summary) : relPath,
        description: String(op.summary || op.description || `${method.toUpperCase()} ${pathTemplate}`),
        inputSchema,
        outputSchema,
        risk: riskForMethod(method),
        binding,
      });
    }
  }
  return dedupePaths(actions);
}

/**
 * The request media type the executor encodes: `application/json` first, then
 * another JSON type, then form-urlencoded, then the first declared type.
 */
function requestMediaType(requestBody: any): string | null {
  const content = requestBody?.content;
  if (!content || typeof content !== 'object') return null;
  const types = Object.keys(content);
  if (types.length === 0) return null;
  const essence = (type: string) => type.split(';', 1)[0]!.trim().toLowerCase();
  return (
    types.find((type) => essence(type) === 'application/json') ??
    types.find((type) => essence(type).endsWith('+json')) ??
    types.find((type) => essence(type) === 'application/x-www-form-urlencoded') ??
    types[0]!
  );
}

function firstServerUrl(doc: any): string | null {
  if (Array.isArray(doc.servers) && doc.servers[0]?.url) return String(doc.servers[0].url);
  return null;
}

function buildOpenApiInput(
  doc: any,
  params: any[],
  requestBody: any,
  context: DerefContext,
): Record<string, unknown> | null {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const p of params) {
    if (!p?.name) continue;
    const parameterSchema = boundedSchema(
      deref(doc, p.schema, new Set(), context) ?? { type: 'string' },
      context,
    );
    properties[p.name] = {
      ...parameterSchema,
      ...(p.description ? { description: String(p.description).slice(0, 4_000) } : {}),
      'x-in': p.in,
    };
    if (p.required) required.push(p.name);
  }

  const body = deref(doc, requestBody, new Set(), context);
  const mediaType = requestMediaType(body);
  if (body?.content && mediaType) {
    const json = body.content[mediaType];
    const bodySchema = deref(doc, (json as any)?.schema, new Set(), context);
    if (bodySchema) {
      properties.body = boundedSchema(bodySchema, context);
      if (body.required) required.push('body');
    }
  }

  if (Object.keys(properties).length === 0) return null;
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
}

function buildOpenApiOutput(
  doc: any,
  responses: any,
  context: DerefContext,
): Record<string, unknown> | null {
  if (!responses || typeof responses !== 'object') return null;
  const ok = responses['200'] ?? responses['201'] ?? responses['2XX'] ?? responses.default;
  const resolved = deref(doc, ok, new Set(), context);
  const content = resolved?.content;
  if (!content) return null;
  const json = content['application/json'] ?? Object.values(content)[0];
  const schema = deref(doc, (json as any)?.schema, new Set(), context);
  return schema ? boundedSchema(schema, context) : null;
}

/** Resolve `$ref` (only `#/...` local refs) recursively, cycle-guarded. */
interface DerefContext {
  refs: Map<string, any>;
  objects: WeakMap<object, any>;
  bounded: WeakMap<object, any>;
}

function deref(
  doc: any,
  node: any,
  seen: Set<string> = new Set(),
  context: DerefContext = { refs: new Map(), objects: new WeakMap(), bounded: new WeakMap() },
): any {
  if (!node || typeof node !== 'object') return node;
  if (typeof node.$ref === 'string') {
    const ref = node.$ref;
    if (!ref.startsWith('#/') || seen.has(ref)) return {};
    if (context.refs.has(ref)) return context.refs.get(ref);
    seen.add(ref);
    const target = resolvePointer(doc, ref.slice(2).split('/'));
    const resolved = deref(doc, target, seen, context);
    context.refs.set(ref, resolved);
    return resolved;
  }
  if (context.objects.has(node)) return context.objects.get(node);
  if (Array.isArray(node)) {
    const out: any[] = [];
    context.objects.set(node, out);
    for (const child of node) out.push(deref(doc, child, new Set(seen), context));
    return out;
  }
  const out: Record<string, unknown> = {};
  context.objects.set(node, out);
  for (const [k, v] of Object.entries(node)) out[k] = deref(doc, v, new Set(seen), context);
  return out;
}

/**
 * Convert a dereferenced schema graph into a bounded, JSON-safe tree. OpenAPI
 * documents commonly reuse the same component through several branches; a
 * naive JSON serialization expands that DAG exponentially even though it is
 * small in memory. Connector schemas are discovery hints, so keep a generous
 * first occurrence and replace repeated/deep branches with an empty schema.
 */
function boundedSchema(node: any, context: DerefContext): any {
  if (!node || typeof node !== 'object') return node;
  const cached = context.bounded.get(node);
  if (cached) return cached;

  let remaining = 2_000;
  const seen = new WeakSet<object>();
  const visit = (value: any, depth: number): any => {
    if (typeof value === 'string') return value.length > 4_000 ? value.slice(0, 4_000) : value;
    if (!value || typeof value !== 'object') return value;
    if (depth >= 64 || remaining-- <= 0 || seen.has(value)) return {};
    seen.add(value);
    if (Array.isArray(value)) return value.slice(0, 200).map((entry) => visit(entry, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value).slice(0, 300)) {
      out[key] = visit(child, depth + 1);
    }
    return out;
  };

  const bounded = visit(node, 0);
  context.bounded.set(node, bounded);
  return bounded;
}

function resolvePointer(doc: any, parts: string[]): any {
  let cur = doc;
  for (const raw of parts) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (cur == null) return undefined;
    cur = cur[key];
  }
  return cur;
}

/* ─── GraphQL (introspection) ────────────────────────────────────────────── */

/**
 * Normalize a GraphQL introspection result (`{ __schema: {...} }` or the inner
 * `__schema`). Query fields → read, Mutation fields → write.
 */
export function normalizeGraphql(introspection: any): NormalizedAction[] {
  const schema = introspection?.__schema ?? introspection?.data?.__schema ?? introspection;
  if (!schema || !Array.isArray(schema.types)) return [];

  const byName = new Map<string, any>();
  for (const t of schema.types) if (t?.name) byName.set(t.name, t);

  const actions: NormalizedAction[] = [];
  const roots: Array<['query' | 'mutation', string | undefined]> = [
    ['query', schema.queryType?.name],
    ['mutation', schema.mutationType?.name],
  ];

  for (const [operation, typeName] of roots) {
    if (!typeName) continue;
    const type = byName.get(typeName);
    if (!type || !Array.isArray(type.fields)) continue;
    for (const field of type.fields) {
      if (!field?.name) continue;
      actions.push({
        path: `${operation}.${seg(field.name)}`,
        name: field.name,
        description: String(field.description || `${operation} ${field.name}`),
        inputSchema: graphqlArgsSchema(field.args),
        outputSchema: { type: 'object', 'x-graphql-type': typeRefName(field.type) },
        risk: operation === 'query' ? 'read' : 'write',
        binding: { kind: 'graphql', operation, field: field.name },
      });
    }
  }
  return dedupePaths(actions);
}

function graphqlArgsSchema(args: any[]): Record<string, unknown> | null {
  if (!Array.isArray(args) || args.length === 0) return null;
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const a of args) {
    if (!a?.name) continue;
    const nonNull = a.type?.kind === 'NON_NULL';
    properties[a.name] = { type: 'string', 'x-graphql-type': typeRefName(a.type) };
    if (nonNull) required.push(a.name);
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
}

function typeRefName(t: any): string {
  let cur = t;
  while (cur && cur.ofType) cur = cur.ofType;
  return cur?.name ?? 'Unknown';
}

/* ─── MCP ────────────────────────────────────────────────────────────────── */

/** Normalize an MCP `listTools` result. Honors readOnlyHint / destructiveHint. */
/**
 * Normalize an MCP server's tools. `dotted`: a dot in a tool name separates
 * path segments (the `kortix` connector's registered operation ids), preserved
 * exactly so a rule names the action as the API does. Every other server's
 * name is normalized as one segment.
 */
export function normalizeMcp(tools: McpToolLike[], opts: { dotted?: boolean } = {}): NormalizedAction[] {
  if (!Array.isArray(tools)) return [];
  const actions: NormalizedAction[] = tools
    .filter((t) => t && typeof t.name === 'string' && t.name)
    .map((t) => ({
      path: opts.dotted ? t.name : seg(t.name),
      name: t.name,
      description: String(t.description || t.name),
      inputSchema: (t.inputSchema as Record<string, unknown>) ?? null,
      outputSchema: (t.outputSchema as Record<string, unknown>) ?? null,
      risk: riskForMcp(t),
      binding: { kind: 'mcp', tool: t.name } as ActionBinding,
    }));
  return dedupePaths(actions);
}

function riskForMcp(t: McpToolLike): Risk {
  if (t.annotations?.destructiveHint) return 'destructive';
  if (t.annotations?.readOnlyHint) return 'read';
  return 'write';
}

/* ─── HTTP (declared routes) ─────────────────────────────────────────────── */

/** Normalize declared HTTP routes (provider=http). */
export function normalizeHttp(routes: HttpRouteSpec[]): NormalizedAction[] {
  if (!Array.isArray(routes)) return [];
  const actions: NormalizedAction[] = routes
    .filter((r) => r && r.name && r.method && r.path)
    .map((r) => ({
      path: seg(r.name),
      name: r.name,
      description: String(r.description || `${r.method.toUpperCase()} ${r.path}`),
      inputSchema: r.inputSchema ?? null,
      outputSchema: r.outputSchema ?? null,
      risk: r.risk ?? riskForMethod(r.method),
      binding: { kind: 'http', method: r.method.toUpperCase(), path: r.path } as ActionBinding,
    }));
  return dedupePaths(actions);
}

/* ─── Composio ──────────────────────────────────────────────────────────── */

/** Normalize Composio session tools, with the tools Kortix runs itself on this toolkit. */
export function normalizeComposio(tools: ComposioToolLike[], toolkit: string): NormalizedAction[] {
  if (!Array.isArray(tools)) return [];
  const prefix = `${toolkit.toUpperCase()}_`;
  const actions: NormalizedAction[] = withKortixComposioTools(tools, toolkit)
    .filter(
      (tool) =>
        tool?.type === 'function' &&
        typeof tool.function?.name === 'string' &&
        tool.function.name.length > 0,
    )
    .map((tool) => {
      const toolSlug = tool.function.name;
      const path = seg(toolSlug.startsWith(prefix) ? toolSlug.slice(prefix.length) : toolSlug);
      const description = String(tool.function.description || toolSlug);
      return {
        path,
        name: toolSlug,
        description,
        inputSchema: normalizeJsonSchema(tool.function.parameters),
        outputSchema: null,
        // The OpenAI wrapper does not retain Composio tool annotations. The
        // reviewed classifier decides; anything it cannot prove a read stays
        // write, so policy evaluation fails closed (action-risk.ts).
        risk: unannotatedActionRisk('composio', { path, description, risk: 'write' }),
        binding: { kind: 'composio', toolkit, toolSlug } as ActionBinding,
      };
    });
  return dedupePaths(actions);
}

function normalizeJsonSchema(schema: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!schema || typeof schema !== 'object') return null;
  return boundedPlainSchema(schema);
}

function boundedPlainSchema(node: unknown): Record<string, unknown> | null {
  let remaining = 2_000;
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') return value.length > 4_000 ? value.slice(0, 4_000) : value;
    if (!value || typeof value !== 'object') return value;
    if (depth >= 64 || remaining-- <= 0 || seen.has(value)) return {};
    seen.add(value);
    if (Array.isArray(value)) return value.slice(0, 200).map((entry) => visit(entry, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value).slice(0, 300)) out[key] = visit(child, depth + 1);
    return out;
  };
  const normalized = visit(node, 0);
  return normalized && typeof normalized === 'object' && !Array.isArray(normalized)
    ? (normalized as Record<string, unknown>)
    : null;
}

/* ─── dispatch ───────────────────────────────────────────────────────────── */
