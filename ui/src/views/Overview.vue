<script setup>
import { computed, ref, onMounted } from 'vue';
import { state, runOp, loadStats, setRoute } from '../store.js';
import { t } from '../i18n.js';
import { BLOCKLIST_ENTRY_LIMIT } from '../validate.js';
import AppButton from '../components/AppButton.vue';
import CopyField from '../components/CopyField.vue';
import Modal from '../components/Modal.vue';
import Segmented from '../components/Segmented.vue';

const BLOCKED = ['deny', 'blocklist', 'tld', 'keyword', 'regex', 'rebind', 'idn', 'cloaked'];

const stats = computed(() => state.stats);
const blockedTotal = computed(() =>
  (stats.value?.byStatus.rows || [])
    .filter((r) => BLOCKED.includes(r.status))
    .reduce((n, r) => n + r.n, 0)
);
const blockedShare = computed(() => {
  const total = stats.value?.byStatus.total || 0;
  return total ? Math.round((blockedTotal.value / total) * 100) : 0;
});

const byStatus = computed(() =>
  [...(stats.value?.byStatus.rows || [])].sort((a, b) => b.n - a.n)
);
const maxStatus = computed(() => Math.max(1, ...byStatus.value.map((r) => r.n)));
const peak = computed(() => Math.max(1, ...(stats.value?.last24h || [])));
const topBlocked = computed(() => stats.value?.topBlocked || []);

const counts = computed(() => ({
  rules: state.rules.length,
  routes: state.routes.length,
  keywords: state.keywords.length,
  regex: state.regex.length,
  tlds: state.tlds.length,
}));

// The blocklist is the only filter whose size is not a user-typed list: it is
// what the worker actually holds in memory, which is the number worth showing
// (and the one that can outgrow the free plan's memory).
const blocklist = computed(() => state.blocklist);
const blocklistEntries = computed(() => blocklist.value?.total ?? 0);
const blocklistLists = computed(() => blocklist.value?.subscriptions.length ?? 0);
const overEntryLimit = computed(
  () => blocklistEntries.value > (blocklist.value?.entryLimit ?? BLOCKLIST_ENTRY_LIMIT)
);

// ---- endpoint + setup guide ---------------------------------------------------

const endpoint = `${location.origin}/dns-query`;
const setupOpen = ref(false);
const guide = ref('browsers');

// Optional client tag: `/dns-query/<tag>` labels the client in the query log.
// Same rules the worker enforces (`?tag=` also works there).
const tag = ref('');
const TAG_RE = /^[a-z0-9](?:[a-z0-9_-]{0,62})$/;
const tagOk = computed(() => TAG_RE.test(tag.value.trim().toLowerCase()));
const tagProblem = computed(() =>
  (tag.value.trim() && !tagOk.value) ? t('Letters, digits, dashes and underscores — e.g. “laptop”.') : ''
);
const taggedEndpoint = computed(() =>
  `${location.origin}/dns-query/${encodeURIComponent(tag.value.trim().toLowerCase())}`
);

const GUIDES = [
  {
    id: 'browsers',
    label: t('Browsers'),
    lines: [
      t('Firefox — Settings → Privacy & Security → DNS over HTTPS → Max Protection → Custom, then paste the endpoint.'),
      t('Chrome / Edge — Settings → Privacy and security → Security → Use secure DNS → With → Custom, then paste the endpoint.'),
    ],
  },
  {
    id: 'router',
    label: t('Router'),
    lines: [
      t('AdGuard Home — Settings → DNS settings → Upstream DNS servers, add the endpoint, then Test upstreams.'),
      t('Pi-hole — run cloudflared against the endpoint and point Pi-hole at 127.0.0.1#5053.'),
    ],
    snippet: 'cloudflared proxy-dns --upstream {endpoint} --port 5053',
  },
  {
    id: 'mobile',
    label: t('Mobile'),
    lines: [
      t('Android — Private DNS only speaks DoT, so use a DoH client app and point it at the endpoint.'),
      t('iOS / macOS — install a DoH configuration profile or use a DoH client app; both just need the endpoint.'),
    ],
  },
  {
    id: 'curl',
    label: t('curl'),
    lines: [t('query.bin is a raw DNS message; the response is one too.')],
    snippet: "curl -sS -H 'content-type: application/dns-message' \\\n  --data-binary @query.bin {endpoint} | xxd",
  },
];

const currentGuide = computed(() => GUIDES.find((g) => g.id === guide.value) || GUIDES[0]);
const snippet = computed(() => (currentGuide.value.snippet || '').replaceAll('{endpoint}', endpoint));

// Test connection: fire a real DoH query from this browser at the endpoint.
// A valid dns-message answer means this device can reach this sinkker.
const TEST_QUERY = 'q80BAAABAAAAAAAAB2V4YW1wbGUDY29tAAABAAE'; // example.com A
const testOpen = ref(false);
const testResult = ref(null);

async function testConnection() {
  testOpen.value = true;
  testResult.value = null;
  await runOp('overview.test', {
    verb: t('Test connection'),
    ok: t('Connected'),
    fn: async () => {
      try {
        const res = await fetch(`${endpoint}?dns=${TEST_QUERY}`, { headers: { accept: 'application/dns-message' } });
        const buf = await res.arrayBuffer();
        testResult.value = res.ok && buf.byteLength > 12 ? 'ok' : 'fail';
      } catch {
        testResult.value = 'fail';
      }
      if (testResult.value !== 'ok') throw new Error('DoH test failed');
    },
  });
}

async function refresh() {
  // fresh=1 bypasses the KV cache — this button is the one that pays for it.
  await runOp('overview.refresh', { verb: t('Refresh overview'), ok: t('Overview up to date'), fn: () => loadStats(true) }).catch(() => {});
}

onMounted(() => loadStats().catch(() => {}));
</script>

<template>
  <div class="space-y-7">
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="text-[21px] font-semibold tracking-tight">{{ t('Overview') }}</h1>
        <p class="hint mt-1">{{ t('What this resolver has seen and what it stopped.') }}</p>
      </div>
      <AppButton busy-key="overview.refresh" :disabled="state.statsError === 'no_d1'" @click="refresh">
        {{ t('Refresh') }}
      </AppButton>
    </div>

    <!-- Endpoint: the one thing every client needs -->
    <section class="panel p-5">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 class="text-[15px] font-medium">{{ t('Connect a client') }}</h2>
          <p class="hint mt-0.5">{{ t('Any DoH client pointed at this endpoint is filtered — no agent, no extra deploy.') }}</p>
        </div>
        <div class="flex items-center gap-2">
          <AppButton small @click="testConnection">{{ t('Test connection') }}</AppButton>
          <AppButton small variant="solid" @click="setupOpen = true">{{ t('Setup guide') }}</AppButton>
        </div>
      </div>

      <div class="mt-4">
        <CopyField :value="endpoint" :label="t('DNS over HTTPS endpoint')" />
      </div>

      <!-- Tag builder: one URL per device, so the log shows who asked -->
      <div class="mt-3 flex flex-col gap-1.5">
        <input
          v-model="tag"
          @input="tag = $event.target.value"
          type="text"
          class="field st sm:w-64"
          :placeholder="t('per-client tag, e.g. laptop')"
          :aria-label="t('Client tag for the DoH URL')"
          autocapitalize="none"
          spellcheck="false"
          :aria-invalid="Boolean(tagProblem)"
          maxlength="63"
        />
        <CopyField
          v-if="tagOk"
          :value="taggedEndpoint"
          :label="t('Tagged DoH endpoint')"
        />
        <p class="hint" :class="tagProblem && 'text-block'" aria-live="polite">
          {{ tagProblem || t('Optional: copy the tagged URL instead and every query from that device is labelled on the Logs page, where the Client filter can show it alone.') }}
        </p>
      </div>

      <div class="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1">
        <p class="hint">
          {{ t('Upstream:') }} <span class="st text-ink">{{ state.upstream?.label || '—' }}</span> ·
          <button type="button" class="underline underline-offset-2 text-muted hover:text-ink" @click="setRoute('settings')">
            {{ t('change') }}
          </button>
        </p>
        <p class="hint">
          {{ counts.routes }} {{ counts.routes === 1 ? t('route answers locally') : t('routes answer locally') }}
        </p>
      </div>
    </section>

    <Modal :open="setupOpen" :title="t('Point a client at this resolver')" @close="setupOpen = false">
      <CopyField :value="endpoint" :label="t('DNS over HTTPS endpoint')" />
      <CopyField
        v-if="tagOk"
        class="mt-2.5"
        :value="taggedEndpoint"
        :label="t('Tagged DoH endpoint')"
      />
      <p v-if="tagOk" class="hint mt-2">
        The tagged URL works in every guide below; queries logged through it carry the
        <span class="st">{{ tag.trim().toLowerCase() }}</span> client tag.
      </p>

      <div class="mt-4">
        <Segmented
          v-model="guide"
          :options="GUIDES.map((g) => ({ value: g.id, label: g.label }))"
          :label="t('Client type')"
        />
      </div>

      <ul class="mt-3.5 space-y-2">
        <li v-for="line in currentGuide.lines" :key="line" class="flex gap-2.5 text-[13px] leading-relaxed">
          <span class="mt-1.5 w-1 h-1 shrink-0 rounded-full bg-beacon" aria-hidden="true" />
          <span>{{ line }}</span>
        </li>
      </ul>

      <div v-if="snippet" class="mt-3.5">
        <CopyField :value="snippet" :label="t('Command')" />
      </div>

      <p class="hint mt-3.5">
        Filtering runs before the answer is cached, so blocked names stay blocked for every client using this
        endpoint. The endpoint requires no credentials — put it behind Cloudflare Access if it must stay private.
      </p>

      <template #footer>
        <div class="flex items-center justify-between gap-3">
          <span class="hint">{{ t('DoH only — plain port 53 is not served by this worker.') }}</span>
          <AppButton small @click="setupOpen = false">{{ t('Done') }}</AppButton>
        </div>
      </template>
    </Modal>

    <Modal :open="testOpen" :title="t('Test connection')" @close="testOpen = false">
      <div
        class="rounded-lg border p-4 text-center"
        :class="testResult === 'ok' ? 'border-pass text-pass' : testResult === 'fail' ? 'border-block text-block' : ''"
      >
        <p class="text-[15px] font-medium" aria-live="polite">
          <template v-if="testResult === 'ok'">{{ t('This device is connected to this sinkker') }}</template>
          <template v-else-if="testResult === 'fail'">{{ t("This device isn't connected to this sinkker") }}</template>
          <template v-else>{{ t('Testing…') }}</template>
        </p>
        <p class="hint mt-1">
          {{ testResult === 'fail' ? t('Check the endpoint URL and your network — the DoH endpoint must be reachable from this browser.') : endpoint }}
        </p>
      </div>
      <template #footer>
        <div class="flex items-center justify-between gap-3">
          <span class="hint">{{ t('Sends a real DNS query for example.com.') }}</span>
          <AppButton small @click="testOpen = false">{{ t('Done') }}</AppButton>
        </div>
      </template>
    </Modal>

    <!-- Empty / unconfigured logging -->
    <div v-if="state.statsError === 'no_d1'" class="panel p-5 rise-in">
      <p class="text-[15px] font-medium">{{ t('No query history is being kept') }}</p>
      <p class="hint mt-1.5 max-w-prose">
        The worker has no <span class="st">LOGS</span> binding, so there is nothing to count yet.
        Create a D1 database, reference it in <span class="st">wrangler.toml</span>, and redeploy:
        counts below start filling in on the next query.
      </p>
      <AppButton variant="solid" class="mt-4" busy-key="overview.recheck" @click="runOp('overview.recheck', { verb: t('Check logging again'), ok: t('Logging available'), fn: () => loadStats(true) }).catch(() => {})">
        {{ t('Check again') }}
      </AppButton>
    </div>

    <template v-else-if="stats">
      <!-- Counters -->
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="panel p-4">
          <p class="text-[12.5px] text-muted">{{ t('Queries logged') }}</p>
          <p class="st text-[26px] mt-1 leading-none">{{ stats.total.toLocaleString() }}</p>
        </div>
        <div class="panel p-4">
          <p class="text-[12.5px] text-muted">{{ t('Stopped by policy') }}</p>
          <p class="st text-[26px] mt-1 leading-none text-block">{{ blockedShare }}%</p>
          <p class="hint mt-1">{{ blockedTotal.toLocaleString() }} {{ t('queries') }}</p>
        </div>
        <div class="panel p-4">
          <p class="text-[12.5px] text-muted">{{ t('Custom rules') }}</p>
          <p class="st text-[26px] mt-1 leading-none">{{ counts.rules }}</p>
          <p class="hint mt-1">{{ counts.routes }} {{ t('routes') }} · {{ counts.keywords }} {{ t('keywords') }} · {{ counts.tlds }} {{ t('TLDs') }}</p>
        </div>
        <div class="panel p-4">
          <p class="text-[12.5px] text-muted">{{ t('Blocklist entries in memory') }}</p>
          <p class="st text-[26px] mt-1 leading-none" :class="overEntryLimit && 'text-block'">
            {{ blocklistEntries.toLocaleString() }}
          </p>
          <p class="hint mt-1">
            {{ blocklistLists }} {{ blocklistLists === 1 ? t('subscription') : t('subscriptions') }}
            <template v-if="blocklist?.totalExceptions">
              · {{ blocklist.totalExceptions.toLocaleString() }} {{ t('exceptions') }}
            </template>
          </p>
        </div>
      </div>

      <!-- Free-plan memory guard: the count above is what the isolate holds. -->
      <div v-if="overEntryLimit" class="panel border-block/40 bg-block/5 p-4 rise-in" role="alert">
        <p class="text-[13px] font-medium text-block">
          More than {{ (blocklist?.entryLimit ?? BLOCKLIST_ENTRY_LIMIT).toLocaleString() }} entries held in memory
        </p>
        <p class="hint mt-1">
          A Worker on the free plan gets 128 MB — a set this large can end the isolate with an
          out-of-memory error, and every query fails while it does. Drop a subscription or switch to a
          smaller list on the
          <button type="button" class="text-ink underline underline-offset-2" @click="setRoute('lists')">
            Filter lists
          </button>
          page.
        </p>
      </div>

      <!-- Volume instrument -->
      <section class="panel p-5">
        <div class="flex items-baseline justify-between gap-4 flex-wrap">
          <div>
            <h2 class="text-[15px] font-medium">{{ t('Query volume by hour of day') }}</h2>
            <p class="hint mt-0.5">{{ t('Last 7 days, local time. Peak {p} queries in an hour.').replace('{p}', peak) }}</p>
          </div>
          <span class="st text-[12.5px] text-muted">{{ stats.last24h.reduce((a, b) => a + b, 0) }} {{ t('total') }}</span>
        </div>

        <div class="mt-4 flex items-end gap-[3px] h-28" role="img" aria-label="Hourly query volume for the last seven days">
          <div
            v-for="(n, h) in stats.last24h"
            :key="h"
            class="flex-1 rounded-t transition-all duration-300"
            :class="n > 0 ? 'bg-beacon/85 hover:bg-beacon' : 'bg-line/60'"
            :style="{ height: Math.max(3, Math.round((n / peak) * 100)) + '%' }"
            :title="`${String(h).padStart(2, '0')}:00 — ${String(h).padStart(2, '0')}:59 · ${n} queries`"
          />
        </div>
        <div class="mt-2 flex justify-between st text-[11.5px] text-muted" aria-hidden="true">
          <span>00</span>
          <span>06</span>
          <span>12</span>
          <span>18</span>
          <span>23</span>
        </div>
      </section>

      <div class="grid lg:grid-cols-2 gap-4">
        <!-- Status mix -->
        <section class="panel p-5">
          <h2 class="text-[15px] font-medium">{{ t('Verification outcomes') }}</h2>
          <p class="hint mt-0.5">{{ t('Share of logged queries by the filter that decided.') }}</p>
          <ul class="mt-4 space-y-3">
            <li v-for="r in byStatus" :key="r.status">
              <div class="flex items-baseline justify-between gap-3 text-[13px]">
                <span class="st">{{ r.status }}</span>
                <span class="st text-muted">{{ r.n.toLocaleString() }}</span>
              </div>
              <div class="mt-1 h-2 rounded-full bg-raised overflow-hidden">
                <div
                  class="h-full rounded-full transition-all duration-500"
                  :class="BLOCKED.includes(r.status) ? 'bg-block' : r.status === 'route' ? 'bg-beacon' : 'bg-pass/70'"
                  :style="{ width: Math.max(2, (r.n / maxStatus) * 100) + '%' }"
                />
              </div>
            </li>
          </ul>
        </section>

        <!-- Top blocked -->
        <section class="panel p-5">
          <div class="flex items-baseline justify-between gap-3">
            <h2 class="text-[15px] font-medium">{{ t('Most blocked domains') }}</h2>
            <button type="button" class="text-[13px] text-muted hover:text-ink underline underline-offset-2" @click="setRoute('logs')">
              {{ t('Open logs') }}
            </button>
          </div>
          <ol class="mt-3">
            <li
              v-for="(r, i) in topBlocked"
              :key="r.domain"
              class="flex items-baseline gap-3 py-2 border-b border-line/70 last:border-0"
            >
              <span class="st text-[12px] text-muted w-6 tabular-nums">{{ String(i + 1).padStart(2, '0') }}</span>
              <span class="st text-[13px] truncate flex-1" :title="r.domain">{{ r.domain }}</span>
              <span class="st text-[13px] text-muted">{{ r.n.toLocaleString() }}</span>
            </li>
          </ol>
          <p v-if="!topBlocked.length" class="hint mt-3">{{ t('Nothing blocked yet — this resolver is letting everything through.') }}</p>
        </section>
      </div>

      <p class="hint">
        {{ counts.rules }} {{ counts.rules === 1 ? t('custom rule on file') : t('custom rules on file') }} —
        <button type="button" class="text-ink underline underline-offset-2" @click="setRoute('rules')">{{ t('manage them') }}</button>.
      </p>
    </template>

    <div v-else-if="state.statsError" class="panel border-block/40 bg-block/5 p-5 rise-in" role="alert">
      <p class="text-[15px] font-medium">{{ t('The statistics could not be read') }}</p>
      <p class="hint mt-1.5 max-w-prose">{{ state.statsError }}</p>
      <AppButton variant="solid" class="mt-4" busy-key="overview.refresh" @click="refresh">{{ t('Try again') }}</AppButton>
    </div>

    <div v-else class="panel p-6 text-center text-muted text-[13px]">
      <span class="block w-5 h-5 mx-auto rounded-full border-2 border-beacon border-t-transparent spin" aria-hidden="true" />
      <p class="mt-3">{{ t('Reading the audit log…') }}</p>
    </div>
  </div>
</template>
