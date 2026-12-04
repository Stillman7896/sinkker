<script setup>
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { state, runOp, loadLogs, loadRules, logPages, setRoute } from '../store.js';
import { api } from '../api.js';
import AppButton from '../components/AppButton.vue';
import ConfirmButton from '../components/ConfirmButton.vue';
import RowMenu from '../components/RowMenu.vue';
import StatusPill from '../components/StatusPill.vue';
import { qtypeLabel } from '../qtype.js';
import { t } from '../i18n.js';

const STATUSES = ['', 'allow', 'deny', 'blocklist', 'tld', 'keyword', 'regex', 'rebind', 'idn', 'none', 'cloaked'];
const LIMITS = [25, 50, 100, 250];
// The quick-action allow is time-boxed: the rule throws out itself at the deadline.
const TEMP_ALLOW_MINUTES = 15;

const search = ref(state.logs.search);
const status = ref(state.logs.status);
const client = ref(state.logs.client);
const limit = ref(state.logs.limit);
let applyTimer = null;

const rows = computed(() => state.logs.rows);
const total = computed(() => state.logs.total);
const noD1 = computed(() => state.statsError === 'no_d1' || state.logs.error === 'no_d1');
const activeFilter = computed(() => Boolean(state.logs.search || state.logs.status || state.logs.client));
// Known tags from the stats call; entries newer than the last refresh still
// show in the table and are clickable there.
const clientOptions = computed(() => state.stats?.topClients || []);

function currentQuery() {
  return {
    search: state.logs.search,
    status: state.logs.status,
    client: state.logs.client && state.logs.client !== 'untagged' ? state.logs.client : '',
    untagged: state.logs.client === 'untagged' ? 1 : '',
    limit: state.logs.limit,
    offset: state.logs.offset,
  };
}

// Every filter change is a D1 read, so a burst of changes (a reset, a select
// then a clear) collapses into the single request this tick asks for.
function queueApply(spec) {
  clearTimeout(applyTimer);
  applyTimer = setTimeout(() => runOp(spec.key, spec.op).catch(() => {}), 0);
}

// Search runs on submit, not per keystroke.
function submitSearch() {
  state.logs.search = search.value.trim();
  state.logs.offset = 0;
  queueApply({
    key: 'logs.search',
    op: {
      verb: t('Search logs'),
      ok: () => t('Showing {n} matches').replace('{n}', state.logs.total.toLocaleString()),
      fn: loadLogs,
    },
  });
}

function applySelects() {
  state.logs.status = status.value;
  state.logs.client = client.value;
  state.logs.offset = 0;
  queueApply({
    key: 'logs.filter',
    op: { verb: t('Apply filters'), ok: () => t('Filtered to {n} rows').replace('{n}', state.logs.total.toLocaleString()), fn: loadLogs },
  });
}

function resetFilters() {
  search.value = '';
  status.value = '';
  client.value = '';
  state.logs.search = ''; // the search field applies on submit, so clear it here
  applySelects();
}

watch(status, applySelects);
watch(client, applySelects);

watch(limit, async (v) => {
  state.logs.limit = v;
  state.logs.offset = 0;
  await loadLogs().catch(() => {});
});

onMounted(() => loadLogs().catch(() => {}));
onBeforeUnmount(() => clearTimeout(applyTimer));

async function refresh() {
  await runOp('logs.refresh', { verb: t('Reload logs'), ok: () => t('{n} rows loaded').replace('{n}', state.logs.total.toLocaleString()), fn: loadLogs }).catch(() => {});
}

async function deleteFiltered() {
  await runOp('logs.deleteFiltered', {
    verb: t('Delete filtered logs'),
    ok: t('{n} rows deleted').replace('{n}', total.value),
    fn: async () => {
      await api.deleteLogs({ ...currentQuery(), clear: undefined });
      state.logs.offset = 0;
      await loadLogs();
    },
  }).catch(() => {});
}

async function clearAll() {
  await runOp('logs.clear', {
    verb: t('Clear all logs'),
    ok: t('Log cleared'),
    fn: async () => {
      await api.deleteLogs({ clear: 1 });
      state.logs.offset = 0;
      await loadLogs();
    },
  }).catch(() => {});
}

async function removeRow(row) {
  await runOp(`logs.del:${row.id}`, {
    verb: t('Delete row'),
    ok: t('{d} entry deleted').replace('{d}', row.domain),
    fn: async () => {
      await api.deleteLog(row.id);
      await loadLogs();
    },
  }).catch(() => {});
}

/** Write a custom rule for the row's domain, so the next query is decided early. */
async function setRule(row, kind) {
  await runOp(`logs.${kind === 'deny' ? 'block' : 'allow'}:${row.domain}`, {
    verb: kind === 'deny' ? t('Block domain') : t('Allow domain'),
    ok: `${row.domain} ${kind === 'deny' ? t('now blocked') : t('now allowed')}`,
    undo: async () => {
      await api.deleteRule(row.domain);
      await loadRules();
    },
    fn: async () => {
      const r = await api.addRule(row.domain, kind);
      await loadRules();
      return r;
    },
  }).catch(() => {});
}

/** The same, but the rule discards itself after TEMP_ALLOW_MINUTES. */
async function allowForAWhile(row) {
  await runOp(`logs.temp:${row.domain}`, {
    verb: t('Allow for 15 minutes'),
    ok: `${row.domain} ${t('allowed for {n} min').replace('{n}', TEMP_ALLOW_MINUTES)}`,
    undo: async () => {
      await api.deleteRule(row.domain);
      await loadRules();
    },
    fn: async () => {
      const r = await api.addRule(row.domain, 'allow', TEMP_ALLOW_MINUTES);
      await loadRules();
      return r;
    },
  }).catch(() => {});
}

async function page(dir) {
  const next = state.logs.offset + dir * state.logs.limit;
  // hasMore is the server's limit+1 probe: it is exact even when the total is capped.
  if (next < 0 || (dir > 0 && !state.logs.hasMore)) return;
  state.logs.offset = next;
  await loadLogs().catch(() => {});
  document.getElementById('log-heading')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function timeOf(ts) {
  const d = new Date(ts);
  const diff = Date.now() - ts;
  const rel = diff < 60_000 ? t('just now')
    : diff < 3_600_000 ? t('{n} min ago').replace('{n}', Math.floor(diff / 60_000))
      : diff < 86_400_000 ? t('{n} h ago').replace('{n}', Math.floor(diff / 3_600_000))
        : t('{n} d ago').replace('{n}', Math.floor(diff / 86_400_000));
  return {
    rel,
    full: d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }),
  };
}
</script>

<template>
  <div class="space-y-5">
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 id="log-heading" class="text-[21px] font-semibold tracking-tight">{{ t('Logs') }}</h1>
        <p class="hint mt-1">
          {{ total.toLocaleString() }}{{ state.logs.totalExact ? '' : '+' }} {{ total === 1 ? t('entry') : t('entries') }}
          <template v-if="activeFilter"> {{ t('matching this filter') }}</template>
        </p>
      </div>
      <div class="flex items-center gap-2">
        <AppButton busy-key="logs.refresh" :disabled="noD1" @click="refresh">{{ t('Reload') }}</AppButton>
        <AppButton v-if="!noD1 && activeFilter" busy-key="logs.deleteFiltered" @click="deleteFiltered">
          {{ t('Delete filtered') }}
        </AppButton>
        <ConfirmButton
          v-if="!noD1 && rows.length"
          :label="t('Clear all')"
          :armed-label="t('Really clear the log?')"
          busy-key="logs.clear"
          @confirm="clearAll"
        />
      </div>
    </div>

    <!-- Filters: the form's send action is what runs the search -->
    <form class="panel flex flex-wrap items-center gap-2.5 p-3" @submit.prevent="submitSearch">
      <label class="flex-1 min-w-[180px]">
        <span class="sr-only">{{ t('Search domain') }}</span>
        <input
          v-model="search"
          type="search" class="field w-full st" :placeholder="t('Search domain…')" spellcheck="false" />
      </label>
      <label class="flex items-center gap-2">
        <span class="text-[12.5px] text-muted hidden sm:inline">{{ t('Status') }}</span>
        <select v-model="status" class="field st">
          <option v-for="s in STATUSES" :key="s" :value="s">{{ s || t('any') }}</option>
        </select>
      </label>
      <label class="flex items-center gap-2">
        <span class="text-[12.5px] text-muted hidden sm:inline">{{ t('Client') }}</span>
        <select v-model="client" class="field st" aria-label="Filter by client">
          <option value="">{{ t('any client') }}</option>
          <option value="untagged">{{ t('untagged') }}</option>
          <option v-for="c in clientOptions" :key="c.client" :value="c.client">{{ c.client }} ({{ c.n }})</option>
        </select>
      </label>
      <label class="flex items-center gap-2">
        <span class="text-[12.5px] text-muted hidden sm:inline">{{ t('Rows') }}</span>
        <select v-model="limit" class="field st">
          <option v-for="l in LIMITS" :key="l" :value="l">{{ l }}</option>
        </select>
      </label>
      <AppButton type="submit" busy-key="logs.search">{{ t('Search') }}</AppButton>
      <button
        v-if="activeFilter"
        type="button"
        class="text-[13px] text-muted hover:text-ink underline underline-offset-2 ml-auto"
        @click="resetFilters"
      >
        {{ t('Reset filter') }}
      </button>
    </form>

    <!-- No logging -->
    <div v-if="noD1" class="panel p-6 text-center">
      <p class="text-[15px] font-medium">The audit log is switched off</p>
      <p class="hint mt-1.5 max-w-prose mx-auto">
        No <span class="st">LOGS</span> D1 database is bound to this worker, so queries are answered but not recorded.
        Bind one and redeploy; the list then fills from the next query onwards.
      </p>
      <AppButton variant="solid" class="mt-4" @click="setRoute('settings')">{{ t('Open settings') }}</AppButton>
    </div>

    <!-- Load failed: this tab only — the rest of the dashboard keeps working -->
    <div v-else-if="state.logs.error" class="panel border-block/40 bg-block/5 p-5 rise-in" role="alert">
      <p class="text-[15px] font-medium">{{ t('The query log could not be loaded') }}</p>
      <p class="hint mt-1.5 max-w-prose">{{ state.logs.error }}</p>
      <AppButton variant="solid" class="mt-4" busy-key="logs.refresh" @click="refresh">{{ t('Try again') }}</AppButton>
    </div>

    <!-- Rows: a real table, labels stay visible, narrow screens scroll it -->
    <section v-else class="panel overflow-hidden">
      <div v-if="rows.length" class="overflow-x-auto">
        <table class="w-full min-w-[620px] border-collapse text-left">
          <caption class="sr-only">{{ t('Recent DNS queries') }}</caption>
          <thead class="text-[12.5px] text-muted border-b border-line">
            <tr>
              <th scope="col" class="px-4 sm:px-5 py-2 font-medium whitespace-nowrap">{{ t('When') }}</th>
              <th scope="col" class="px-3 py-2 font-medium">{{ t('Domain') }}</th>
              <th scope="col" class="px-3 py-2 font-medium whitespace-nowrap">{{ t('Outcome') }}</th>
              <th scope="col" class="px-3 py-2 font-medium whitespace-nowrap">{{ t('Client') }}</th>
              <th scope="col" class="px-3 py-2 font-medium whitespace-nowrap">{{ t('Type') }}</th>
              <th scope="col" class="px-4 sm:px-5 py-2 font-medium text-right"><span class="sr-only">Action</span></th>
            </tr>
          </thead>
          <tbody class="divide-y divide-line/70">
            <tr v-for="r in rows" :key="r.id" class="hover:bg-raised/60 transition-colors">
              <td class="px-4 sm:px-5 py-3 whitespace-nowrap st text-[12.5px] text-muted" :title="timeOf(r.ts).full">
                {{ timeOf(r.ts).rel }}
              </td>
              <td class="px-3 py-3 w-full min-w-0">
                <span class="st text-[13.5px] truncate block" :title="r.domain">{{ r.domain }}</span>
              </td>
              <td class="px-3 py-3 whitespace-nowrap">
                <StatusPill :status="r.status" />
              </td>
              <td class="px-3 py-3 whitespace-nowrap">
                <button
                  v-if="r.client"
                  type="button"
                  class="st text-[12.5px] rounded border border-line px-1.5 py-0.5 text-muted hover:text-ink hover:bg-raised transition-colors"
                  :title="t('Show only queries from {c}').replace('{c}', r.client)"
                  @click="client = r.client"
                >
                  {{ r.client }}
                </button>
                <span v-else class="st text-[12.5px] text-muted/60">—</span>
              </td>
              <td class="px-3 py-3 whitespace-nowrap st text-[12.5px] text-muted">{{ qtypeLabel(r.qtype) }}</td>
              <td class="px-4 sm:px-5 py-3 text-right whitespace-nowrap">
                <RowMenu
                  :label="t('Quick actions for {d}').replace('{d}', r.domain)"
                  :keys="[`logs.allow:${r.domain}`, `logs.temp:${r.domain}`, `logs.block:${r.domain}`, `logs.del:${r.id}`]"
                  :temp-label="t('Allow for 15 minutes')"
                  @allow="setRule(r, 'allow')"
                  @temp="allowForAWhile(r)"
                  @block="setRule(r, 'deny')"
                  @remove="removeRow(r)"
                />
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="!rows.length" class="px-5 py-10 text-center">
        <p class="text-[14px] font-medium">{{ activeFilter ? t('Nothing matches that filter.') : t('The log is empty.') }}</p>
        <p class="hint mt-1.5">
          {{ activeFilter ? t('Clear the filter to see everything recorded.') : t('Queries will appear here as clients use this resolver.') }}
        </p>
      </div>

      <!-- Pager: hasMore is exact even when the reported total is capped -->
      <div v-if="state.logs.hasMore || state.logs.offset > 0" class="flex items-center gap-3 px-4 sm:px-5 py-3 border-t border-line">
        <AppButton small :disabled="state.logs.offset === 0" @click="page(-1)">{{ t('Previous') }}</AppButton>
        <span class="st text-[12.5px] text-muted mx-auto">
          {{ logPages.page }} / {{ logPages.pages }}
        </span>
        <AppButton small :disabled="!state.logs.hasMore" @click="page(1)">
          {{ t('Next page') }}
        </AppButton>
      </div>
    </section>
  </div>
</template>

<style scoped>
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
}
</style>