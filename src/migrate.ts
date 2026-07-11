/**
 * Migrate issues from Linear to a self-hosted Plane instance.
 *
 * Exports every issue from Linear (GraphQL) and loads it into Plane (REST):
 * projects, states, labels, descriptions (markdown -> HTML + a footer linking
 * back to the original), comments, sub-issues, priorities and assignees
 * (matched by email). On top of that it reconstructs structure from labels:
 * configurable prefixes map issues into Plane Modules (e.g. epics, milestones)
 * and Cycles (e.g. sprints).
 *
 * Usage:
 *   npx tsx src/migrate.ts [flags]
 *
 * Flags:
 *   --dry-run             export + mapping tables only, no writes to Plane
 *   --project <name>      migrate a single project ("General" = no-project)
 *   --limit <n>           process at most n issues (for a pilot run)
 *   --config <path>       config file (default: migration.config.json)
 *   --state-file <path>   resume/state file
 *                         (default: .linear-plane-migration.json)
 *
 * Env (.env):
 *   LINEAR_API_KEY, PLANE_API_KEY, PLANE_BASE_URL, PLANE_WORKSPACE_SLUG
 *
 * Idempotency: every create is sent with external_source="linear" + external_id
 * (the Linear UUID); the linearId -> planeId mapping is written to the state
 * file after each success, so the script can be interrupted and resumed without
 * creating duplicates.
 */

import { config as loadEnv } from 'dotenv';
import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { argv, exit, env, stdout } from 'node:process';

loadEnv();
loadEnv({ path: '.env.local' });

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface CustomState {
  name: string;
  group: 'backlog' | 'unstarted' | 'started' | 'completed' | 'cancelled';
  color: string;
}

interface MigrationConfig {
  throttleMs: number;
  noProjectName: string;
  stateMap: Record<string, string>;
  fallbackState: string;
  duplicateLabel: string;
  customStates: CustomState[];
  priorityMap: Record<string, string>;
  labelColors: Record<string, string>;
  defaultLabelColor: string;
  containers: { modulePrefixes: string[]; cyclePrefixes: string[] };
  footer: boolean;
}

const DEFAULT_CONFIG: MigrationConfig = {
  throttleMs: 1250, // ~48 req/min, safely under Plane's default 60/min limit
  noProjectName: 'General',
  stateMap: {
    Backlog: 'Backlog',
    Todo: 'Todo',
    'In Progress': 'In Progress',
    'In Review': 'In Review',
    Done: 'Done',
    Canceled: 'Cancelled',
    Duplicate: 'Cancelled',
  },
  fallbackState: 'Backlog',
  duplicateLabel: 'duplicate',
  customStates: [{ name: 'In Review', group: 'started', color: '#F59E0B' }],
  priorityMap: { '0': 'none', '1': 'urgent', '2': 'high', '3': 'medium', '4': 'low' },
  labelColors: {
    Feature: '#BB87FC',
    Bug: '#EB5757',
    Improvement: '#4EA7FC',
    duplicate: '#94A3B8',
  },
  defaultLabelColor: '#8B8D98',
  containers: { modulePrefixes: ['epic:', 'phase:'], cyclePrefixes: ['sprint:'] },
  footer: true,
};

function loadConfig(path: string): MigrationConfig {
  if (!existsSync(path)) return DEFAULT_CONFIG;
  const user = JSON.parse(readFileSync(path, 'utf8')) as Partial<MigrationConfig>;
  return {
    ...DEFAULT_CONFIG,
    ...user,
    containers: { ...DEFAULT_CONFIG.containers, ...(user.containers ?? {}) },
  };
}

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

interface Args {
  dryRun: boolean;
  project?: string;
  limit?: number;
  stateFile: string;
  configFile: string;
}

function parseArgs(): Args {
  const args: Args = {
    dryRun: false,
    stateFile: '.linear-plane-migration.json',
    configFile: 'migration.config.json',
  };
  for (let i = 2; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--dry-run') args.dryRun = true;
    else if (v === '--project') args.project = argv[++i];
    else if (v === '--limit') args.limit = Number(argv[++i]);
    else if (v === '--state-file') args.stateFile = argv[++i];
    else if (v === '--config') args.configFile = argv[++i];
    else {
      console.error(`Unknown flag: ${v}. See the header of this file.`);
      exit(1);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface LinearComment {
  id: string;
  body: string;
  createdAt: string;
  user: { name: string; email: string } | null;
}

interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  priority: number;
  estimate: number | null;
  dueDate: string | null;
  createdAt: string;
  url: string;
  state: { name: string; type: string };
  labels: { nodes: { name: string }[] };
  assignee: { name: string; email: string } | null;
  creator: { name: string; email: string } | null;
  parent: { id: string; identifier: string } | null;
  project: { name: string } | null;
  comments: { nodes: LinearComment[] };
}

interface MigrationState {
  issueEndpoint?: 'work-items' | 'issues';
  projects: Record<string, string>;
  states: Record<string, string>;
  labels: Record<string, string>;
  modules: Record<string, string>;
  cycles: Record<string, string>;
  issues: Record<string, { planeId: string; projectId: string; identifier: string }>;
  comments: Record<string, string>;
  parentsPatched: Record<string, boolean>;
  containersLinked: Record<string, boolean>;
  failed: { type: string; linearId: string; identifier?: string; error: string }[];
}

function loadState(path: string): MigrationState {
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as MigrationState;
  return {
    projects: {},
    states: {},
    labels: {},
    modules: {},
    cycles: {},
    issues: {},
    comments: {},
    parentsPatched: {},
    containersLinked: {},
    failed: [],
  };
}

let statePath = '';
let state: MigrationState;

function flushState() {
  writeFileSync(statePath, JSON.stringify(state, null, 2));
}

// ---------------------------------------------------------------------------
// Linear (GraphQL)
// ---------------------------------------------------------------------------

const LINEAR_QUERY = `
  query Issues($after: String) {
    issues(first: 50, after: $after, includeArchived: true) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id identifier title description priority estimate dueDate createdAt url
        state { name type }
        labels { nodes { name } }
        assignee { name email }
        creator { name email }
        parent { id identifier }
        project { name }
        comments(first: 50) { nodes { id body createdAt user { name email } } }
      }
    }
  }
`;

async function fetchLinearIssues(apiKey: string): Promise<LinearIssue[]> {
  const issues: LinearIssue[] = [];
  let after: string | null = null;
  for (;;) {
    const res = await fetch('https://api.linear.app/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: apiKey },
      body: JSON.stringify({ query: LINEAR_QUERY, variables: { after } }),
    });
    if (!res.ok) throw new Error(`Linear API ${res.status}: ${await res.text()}`);
    const json = (await res.json()) as {
      errors?: { message: string }[];
      data?: { issues: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: LinearIssue[] } };
    };
    if (json.errors?.length) throw new Error(`Linear GraphQL: ${json.errors.map((e) => e.message).join('; ')}`);
    if (!json.data) throw new Error('Linear GraphQL: empty response');
    issues.push(...json.data.issues.nodes);
    stdout.write(`\r  Linear export: ${issues.length} issues...`);
    if (!json.data.issues.pageInfo.hasNextPage) break;
    after = json.data.issues.pageInfo.endCursor;
  }
  console.log();
  return issues;
}

// ---------------------------------------------------------------------------
// Plane (REST) — throttling + retry
// ---------------------------------------------------------------------------

let throttleMs = 1250;
let lastRequestAt = 0;

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

interface PlaneClient {
  baseUrl: string;
  apiKey: string;
  slug: string;
}

async function planeFetch(
  client: PlaneClient,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  for (let attempt = 1; ; attempt++) {
    const wait = lastRequestAt + throttleMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    let res: Response;
    try {
      res = await fetch(`${client.baseUrl}/api/v1/workspaces/${client.slug}${path}`, {
        method,
        headers: { 'X-API-Key': client.apiKey, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      if (attempt >= 3) throw err;
      console.warn(`  ! Network error (${method} ${path}), retry ${attempt}/3...`);
      await sleep(2000 * attempt);
      continue;
    }
    if (res.status === 429) {
      const reset = Number(res.headers.get('X-RateLimit-Reset'));
      const waitMs = Number.isFinite(reset) && reset > 0 ? Math.max(reset * 1000 - Date.now(), 1000) + 1000 : 15000;
      console.warn(`  ! 429 rate limit, waiting ${Math.round(waitMs / 1000)}s...`);
      await sleep(waitMs);
      continue;
    }
    if (res.status >= 500 && attempt < 3) {
      console.warn(`  ! Plane ${res.status} (${method} ${path}), retry ${attempt}/3...`);
      await sleep(2000 * attempt);
      continue;
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json };
  }
}

function listItems(json: any): any[] {
  if (Array.isArray(json)) return json;
  if (json && Array.isArray(json.results)) return json.results;
  return [];
}

/** Plane >= v1.x uses /work-items/, older API /issues/ — detect once. */
async function resolveIssueEndpoint(client: PlaneClient, anyProjectId: string): Promise<'work-items' | 'issues'> {
  if (state.issueEndpoint) return state.issueEndpoint;
  const probe = await planeFetch(client, 'GET', `/projects/${anyProjectId}/work-items/?per_page=1`);
  state.issueEndpoint = probe.status === 404 ? 'issues' : 'work-items';
  flushState();
  return state.issueEndpoint;
}

// ---------------------------------------------------------------------------
// Transformations
// ---------------------------------------------------------------------------

function projectNameOf(issue: LinearIssue, config: MigrationConfig): string {
  return issue.project?.name ?? config.noProjectName;
}

/** Plane rejects names with special characters (e.g. a hyphen) for projects,
 *  modules and cycles. Reduce to letters/digits/spaces. */
function sanitizeName(name: string): string {
  return name.replace(/[^A-Za-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Plane project identifier: uppercase letters/digits from the name, max 6. */
function projectIdentifier(name: string): string {
  const clean = name.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return (clean || 'PROJ').slice(0, 6);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Linear content is user-authored markdown, and marked passes raw HTML through
// verbatim — so sanitize before it becomes description_html/comment_html in Plane,
// stripping <script>, event handlers and javascript:/data: URLs (stored XSS).
const SANITIZE_OPTS: sanitizeHtml.IOptions = {
  allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img', 'h1', 'h2', 'del', 'ins', 'input']),
  allowedAttributes: {
    ...sanitizeHtml.defaults.allowedAttributes,
    a: ['href', 'name', 'target', 'rel'],
    img: ['src', 'alt', 'title', 'width', 'height'],
    input: ['type', 'checked', 'disabled'],
    td: ['align'],
    th: ['align'],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowProtocolRelative: false,
};

async function mdToHtml(md: string | null): Promise<string> {
  if (!md || !md.trim()) return '';
  const rawHtml = await marked.parse(md);
  return sanitizeHtml(rawHtml, SANITIZE_OPTS);
}

function issueFooter(issue: LinearIssue): string {
  const bits = [
    `Migrated from Linear: <a href="${issue.url}">${issue.identifier}</a>`,
    `created ${issue.createdAt.slice(0, 10)}${issue.creator ? ` by ${escapeHtml(issue.creator.name)}` : ''}`,
  ];
  if (issue.assignee) bits.push(`original assignee: ${escapeHtml(issue.assignee.name)}`);
  if (issue.estimate != null) bits.push(`estimate: ${issue.estimate}`);
  if (issue.dueDate) bits.push(`due: ${issue.dueDate}`);
  return `<hr><p><em>${bits.join(' · ')}</em></p>`;
}

function commentHeader(c: LinearComment): string {
  const author = c.user ? escapeHtml(c.user.name) : 'unknown author';
  return `<p><em>${author}, ${c.createdAt.slice(0, 10)} (from Linear):</em></p>`;
}

// ---------------------------------------------------------------------------
// Dry run — mapping tables
// ---------------------------------------------------------------------------

function printDryRun(issues: LinearIssue[], config: MigrationConfig) {
  const byProject = new Map<string, LinearIssue[]>();
  for (const i of issues) {
    const p = projectNameOf(i, config);
    byProject.set(p, [...(byProject.get(p) ?? []), i]);
  }

  console.log('\n=== DRY RUN — nothing will be written ===\n');
  console.log('Projects (Linear -> Plane, identifier):');
  for (const [name, list] of byProject) {
    console.log(`  ${name.padEnd(24)} -> ${sanitizeName(name)} [${projectIdentifier(name)}]  (${list.length} issues)`);
  }

  const stateCount = new Map<string, number>();
  const labelCount = new Map<string, number>();
  const assigneeCount = new Map<string, number>();
  const prioCount = new Map<string, number>();
  let crossProjectParents = 0;
  const byId = new Map(issues.map((i) => [i.id, i]));
  let comments = 0;
  for (const i of issues) {
    stateCount.set(i.state.name, (stateCount.get(i.state.name) ?? 0) + 1);
    for (const l of i.labels.nodes) labelCount.set(l.name, (labelCount.get(l.name) ?? 0) + 1);
    const a = i.assignee ? `${i.assignee.name} <${i.assignee.email}>` : '(unassigned)';
    assigneeCount.set(a, (assigneeCount.get(a) ?? 0) + 1);
    const prio = config.priorityMap[String(i.priority)] ?? 'none';
    prioCount.set(prio, (prioCount.get(prio) ?? 0) + 1);
    comments += i.comments.nodes.length;
    if (i.parent) {
      const parent = byId.get(i.parent.id);
      if (parent && projectNameOf(parent, config) !== projectNameOf(i, config)) crossProjectParents++;
    }
  }

  console.log('\nStates (Linear -> Plane):');
  for (const [name, n] of stateCount) {
    const target = config.stateMap[name] ?? `${config.fallbackState} (unmapped -> fallback)`;
    console.log(`  ${name.padEnd(14)} -> ${target}  (${n})`);
  }
  console.log('\nPriorities:');
  for (const [p, n] of prioCount) console.log(`  ${p.padEnd(8)} ${n}`);
  console.log('\nLabels:');
  for (const [l, n] of labelCount) console.log(`  ${l.padEnd(14)} ${n}`);

  const moduleNames = new Set<string>();
  const cycleNames = new Set<string>();
  for (const [l] of labelCount) {
    if (config.containers.modulePrefixes.some((p) => l.startsWith(p))) moduleNames.add(sanitizeName(l));
    else if (config.containers.cyclePrefixes.some((p) => l.startsWith(p))) cycleNames.add(sanitizeName(l));
  }
  console.log(`\nStructure -> Modules (${config.containers.modulePrefixes.join(', ')}): ${[...moduleNames].join(', ') || '(none)'}`);
  console.log(`Structure -> Cycles (${config.containers.cyclePrefixes.join(', ')}): ${[...cycleNames].join(', ') || '(none)'}`);

  console.log('\nAssignees (matched by email against Plane workspace members):');
  for (const [a, n] of assigneeCount) console.log(`  ${a.padEnd(52)} ${n}`);
  console.log(`\nComments to migrate: ${comments}`);
  console.log(`Sub-issues whose parent is in a DIFFERENT project (parent link skipped): ${crossProjectParents}`);

  const est = issues.length * 2 + comments + 20;
  console.log(`\nRoughly ~${est} requests to Plane -> ~${Math.ceil((est * config.throttleMs) / 60000)} min at ~48 req/min.`);
}

// ---------------------------------------------------------------------------
// Load into Plane
// ---------------------------------------------------------------------------

async function ensureProject(client: PlaneClient, name: string): Promise<string> {
  if (state.projects[name]) return state.projects[name];
  const planeName = sanitizeName(name);
  const list = await planeFetch(client, 'GET', '/projects/?per_page=100');
  const existing = listItems(list.json).find((p: any) => p.name === planeName || p.name === name);
  if (existing) {
    state.projects[name] = existing.id;
    // Projects created via the API default module/cycle views to off — enable them.
    if (existing.module_view === false || existing.cycle_view === false) {
      await planeFetch(client, 'PATCH', `/projects/${existing.id}/`, { module_view: true, cycle_view: true });
    }
  } else {
    const res = await planeFetch(client, 'POST', '/projects/', {
      name: planeName,
      identifier: projectIdentifier(name),
      module_view: true,
      cycle_view: true,
    });
    if (res.status >= 300)
      throw new Error(`Cannot create project "${name}" (as "${planeName}"): ${res.status} ${JSON.stringify(res.json)}`);
    state.projects[name] = res.json.id;
  }
  flushState();
  return state.projects[name];
}

async function ensureStates(client: PlaneClient, projectId: string, config: MigrationConfig): Promise<void> {
  const needed = new Set(Object.values(config.stateMap));
  needed.add(config.fallbackState);
  const list = await planeFetch(client, 'GET', `/projects/${projectId}/states/?per_page=100`);
  for (const s of listItems(list.json)) state.states[`${projectId}:${s.name}`] = s.id;
  for (const cs of config.customStates) {
    if (!state.states[`${projectId}:${cs.name}`]) {
      const res = await planeFetch(client, 'POST', `/projects/${projectId}/states/`, {
        name: cs.name,
        group: cs.group,
        color: cs.color,
      });
      if (res.status >= 300) throw new Error(`Cannot create state "${cs.name}": ${res.status} ${JSON.stringify(res.json)}`);
      state.states[`${projectId}:${cs.name}`] = res.json.id;
    }
  }
  flushState();
  for (const s of needed) {
    if (!state.states[`${projectId}:${s}`])
      throw new Error(`Missing state "${s}" in project ${projectId} — add it to customStates in your config.`);
  }
}

async function ensureLabel(client: PlaneClient, projectId: string, name: string, config: MigrationConfig): Promise<string> {
  const key = `${projectId}:${name}`;
  if (state.labels[key]) return state.labels[key];
  const list = await planeFetch(client, 'GET', `/projects/${projectId}/labels/?per_page=100`);
  for (const l of listItems(list.json)) state.labels[`${projectId}:${l.name}`] = l.id;
  if (!state.labels[key]) {
    const res = await planeFetch(client, 'POST', `/projects/${projectId}/labels/`, {
      name,
      color: config.labelColors[name] ?? config.defaultLabelColor,
    });
    if (res.status >= 300) throw new Error(`Cannot create label "${name}": ${res.status} ${JSON.stringify(res.json)}`);
    state.labels[key] = res.json.id;
  }
  flushState();
  return state.labels[key];
}

// Modules = epics/milestones (modulePrefixes); Cycles = sprints (cyclePrefixes).
async function ensureModule(client: PlaneClient, projectId: string, name: string): Promise<string> {
  const key = `${projectId}:${name}`;
  if (state.modules[key]) return state.modules[key];
  const list = await planeFetch(client, 'GET', `/projects/${projectId}/modules/?per_page=100`);
  for (const m of listItems(list.json)) state.modules[`${projectId}:${m.name}`] = m.id;
  if (!state.modules[key]) {
    const res = await planeFetch(client, 'POST', `/projects/${projectId}/modules/`, { name });
    if (res.status >= 300) throw new Error(`Cannot create module "${name}": ${res.status} ${JSON.stringify(res.json)}`);
    state.modules[key] = res.json.id;
  }
  flushState();
  return state.modules[key];
}

async function ensureCycle(client: PlaneClient, projectId: string, name: string): Promise<string> {
  const key = `${projectId}:${name}`;
  if (state.cycles[key]) return state.cycles[key];
  const list = await planeFetch(client, 'GET', `/projects/${projectId}/cycles/?per_page=100`);
  for (const c of listItems(list.json)) state.cycles[`${projectId}:${c.name}`] = c.id;
  if (!state.cycles[key]) {
    // The cycle serializer reads project_id from the body, not just the URL.
    const res = await planeFetch(client, 'POST', `/projects/${projectId}/cycles/`, { name, project_id: projectId });
    if (res.status >= 300) throw new Error(`Cannot create cycle "${name}": ${res.status} ${JSON.stringify(res.json)}`);
    state.cycles[key] = res.json.id;
  }
  flushState();
  return state.cycles[key];
}

async function fetchMembers(client: PlaneClient): Promise<Map<string, string>> {
  const res = await planeFetch(client, 'GET', '/members/');
  const map = new Map<string, string>();
  for (const m of listItems(res.json)) {
    const email: string | undefined = m.email ?? m.member?.email;
    const id: string | undefined = m.member?.id ?? m.id;
    if (email && id) map.set(email.toLowerCase(), id);
  }
  return map;
}

async function migrate(client: PlaneClient, issues: LinearIssue[], config: MigrationConfig) {
  // 1. Projects
  const projectNames = [...new Set(issues.map((i) => projectNameOf(i, config)))];
  console.log(`\nProjects: ${projectNames.join(', ')}`);
  for (const name of projectNames) await ensureProject(client, name);

  // 2. States + endpoint
  const endpoint = await resolveIssueEndpoint(client, Object.values(state.projects)[0]);
  console.log(`Issue endpoint: /${endpoint}/`);
  for (const name of projectNames) await ensureStates(client, state.projects[name], config);

  // 3. Members (assignee by email)
  const members = await fetchMembers(client);
  console.log(`Plane workspace members: ${[...members.keys()].join(', ') || '(none — issues will be unassigned)'}`);

  // 4. Issues
  let created = 0;
  let skipped = 0;
  for (const issue of issues) {
    if (state.issues[issue.id]) {
      skipped++;
      continue;
    }
    const projectId = state.projects[projectNameOf(issue, config)];
    try {
      const stateName = config.stateMap[issue.state.name] ?? config.fallbackState;
      const labelNames = issue.labels.nodes.map((l) => l.name);
      if (issue.state.name === 'Duplicate' && config.duplicateLabel) labelNames.push(config.duplicateLabel);
      const labelIds: string[] = [];
      for (const l of labelNames) labelIds.push(await ensureLabel(client, projectId, l, config));

      const assigneeId = issue.assignee ? members.get(issue.assignee.email.toLowerCase()) : undefined;
      const descriptionHtml = (await mdToHtml(issue.description)) + (config.footer ? issueFooter(issue) : '');

      const payload: Record<string, unknown> = {
        name: issue.title,
        description_html: descriptionHtml,
        priority: config.priorityMap[String(issue.priority)] ?? 'none',
        state: state.states[`${projectId}:${stateName}`],
        labels: labelIds,
        external_source: 'linear',
        external_id: issue.id,
      };
      if (assigneeId) payload.assignees = [assigneeId];
      if (issue.dueDate) payload.target_date = issue.dueDate;

      let res = await planeFetch(client, 'POST', `/projects/${projectId}/${endpoint}/`, payload);
      if (res.status === 400 && payload.assignees) {
        // e.g. member not part of the project — retry without the assignee
        delete payload.assignees;
        res = await planeFetch(client, 'POST', `/projects/${projectId}/${endpoint}/`, payload);
      }
      if (res.status === 409 && res.json?.id) {
        // already exists with this external_id (e.g. an interrupted run)
        state.issues[issue.id] = { planeId: res.json.id, projectId, identifier: issue.identifier };
        flushState();
        skipped++;
        continue;
      }
      if (res.status >= 300) throw new Error(`${res.status} ${JSON.stringify(res.json)}`);
      state.issues[issue.id] = { planeId: res.json.id, projectId, identifier: issue.identifier };
      flushState();
      created++;
      console.log(`  [${created + skipped}/${issues.length}] ${issue.identifier} -> ${res.json.id}`);

      // 5. Comments (chronological)
      const comments = [...issue.comments.nodes].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (const c of comments) {
        if (state.comments[c.id]) continue;
        const cRes = await planeFetch(client, 'POST', `/projects/${projectId}/${endpoint}/${res.json.id}/comments/`, {
          comment_html: commentHeader(c) + (await mdToHtml(c.body)),
          external_source: 'linear',
          external_id: c.id,
        });
        if (cRes.status >= 300) {
          state.failed.push({ type: 'comment', linearId: c.id, identifier: issue.identifier, error: `${cRes.status} ${JSON.stringify(cRes.json)}` });
        } else {
          state.comments[c.id] = cRes.json.id;
        }
        flushState();
      }
    } catch (err) {
      state.failed.push({ type: 'issue', linearId: issue.id, identifier: issue.identifier, error: String(err) });
      flushState();
      console.error(`  x ${issue.identifier}: ${String(err)}`);
    }
  }

  // 6. Sub-issues (second pass — parents already exist)
  let parented = 0;
  let crossProject = 0;
  for (const issue of issues) {
    if (!issue.parent || state.parentsPatched[issue.id]) continue;
    const child = state.issues[issue.id];
    const parent = state.issues[issue.parent.id];
    if (!child || !parent) continue;
    if (child.projectId !== parent.projectId) {
      crossProject++;
      continue;
    }
    const res = await planeFetch(client, 'PATCH', `/projects/${child.projectId}/${endpoint}/${child.planeId}/`, {
      parent: parent.planeId,
    });
    if (res.status >= 300) {
      state.failed.push({ type: 'parent', linearId: issue.id, identifier: issue.identifier, error: `${res.status} ${JSON.stringify(res.json)}` });
    } else {
      state.parentsPatched[issue.id] = true;
      parented++;
    }
    flushState();
  }

  // 6b. Structure: modulePrefixes -> Modules, cyclePrefixes -> Cycles
  let moduleLinks = 0;
  let cycleLinks = 0;
  for (const issue of issues) {
    if (state.containersLinked[issue.id]) continue;
    const rec = state.issues[issue.id];
    if (!rec) continue;
    try {
      const moduleIds: string[] = [];
      let cycleId: string | undefined;
      for (const l of issue.labels.nodes) {
        if (config.containers.modulePrefixes.some((p) => l.name.startsWith(p))) {
          moduleIds.push(await ensureModule(client, rec.projectId, sanitizeName(l.name)));
        } else if (config.containers.cyclePrefixes.some((p) => l.name.startsWith(p))) {
          cycleId = await ensureCycle(client, rec.projectId, sanitizeName(l.name));
        }
      }
      for (const mid of moduleIds) {
        const r = await planeFetch(client, 'POST', `/projects/${rec.projectId}/modules/${mid}/module-issues/`, { issues: [rec.planeId] });
        if (r.status >= 300)
          state.failed.push({ type: 'module-issue', linearId: issue.id, identifier: issue.identifier, error: `${r.status} ${JSON.stringify(r.json)}` });
        else moduleLinks++;
      }
      if (cycleId) {
        const r = await planeFetch(client, 'POST', `/projects/${rec.projectId}/cycles/${cycleId}/cycle-issues/`, { issues: [rec.planeId] });
        if (r.status >= 300)
          state.failed.push({ type: 'cycle-issue', linearId: issue.id, identifier: issue.identifier, error: `${r.status} ${JSON.stringify(r.json)}` });
        else cycleLinks++;
      }
      state.containersLinked[issue.id] = true;
      flushState();
    } catch (err) {
      state.failed.push({ type: 'container', linearId: issue.id, identifier: issue.identifier, error: String(err) });
      flushState();
    }
  }

  // 7. Summary
  console.log('\n=== Summary ===');
  console.log(`Created: ${created}, skipped (already migrated): ${skipped}, sub-issue links: ${parented}`);
  console.log(`Modules: ${Object.keys(state.modules).length} (links: ${moduleLinks}), Cycles: ${Object.keys(state.cycles).length} (links: ${cycleLinks})`);
  if (crossProject) console.log(`Skipped parent links (different project): ${crossProject}`);
  console.log(`Comments migrated in total: ${Object.keys(state.comments).length}`);
  if (state.failed.length) {
    console.log(`\nERRORS (${state.failed.length}) — fix and re-run (idempotent):`);
    for (const f of state.failed) console.log(`  [${f.type}] ${f.identifier ?? f.linearId}: ${f.error}`);
  } else {
    console.log('No errors.');
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs();
  statePath = args.stateFile;
  state = loadState(statePath);
  const config = loadConfig(args.configFile);
  throttleMs = config.throttleMs;

  const linearKey = env.LINEAR_API_KEY;
  if (!linearKey) {
    console.error('Missing LINEAR_API_KEY (Linear -> Settings -> Security & access -> Personal API keys).');
    exit(1);
  }

  console.log('Exporting from Linear...');
  let issues = await fetchLinearIssues(linearKey);
  console.log(`Total: ${issues.length} issues.`);

  if (args.project) {
    issues = issues.filter((i) => projectNameOf(i, config).toLowerCase() === args.project!.toLowerCase());
    console.log(`Filter --project "${args.project}": ${issues.length} issues.`);
  }
  // Stable order: by creation date (readable progress and reproducibility).
  issues.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (args.limit && Number.isFinite(args.limit)) {
    issues = issues.slice(0, args.limit);
    console.log(`Filter --limit: ${issues.length} issues.`);
  }

  if (args.dryRun) {
    printDryRun(issues, config);
    return;
  }

  const baseUrl = env.PLANE_BASE_URL?.replace(/\/+$/, '');
  const apiKey = env.PLANE_API_KEY;
  const slug = env.PLANE_WORKSPACE_SLUG;
  if (!baseUrl || !apiKey || !slug) {
    console.error('Missing PLANE_BASE_URL / PLANE_API_KEY / PLANE_WORKSPACE_SLUG.');
    exit(1);
  }

  await migrate({ baseUrl, apiKey, slug }, issues, config);
}

main().catch((err) => {
  console.error(err);
  exit(1);
});
