<script setup>
import { ref, computed } from 'vue';
import { state, runOp, boot, loadLists, loadBlocklists, setRoute } from '../store.js';
import { t } from '../i18n.js';
import { api } from '../api.js';
import AppButton from '../components/AppButton.vue';
import ConfirmButton from '../components/ConfirmButton.vue';
import ToggleSwitch from '../components/ToggleSwitch.vue';
import {
  normalizeTld,
  normalizeKeyword,
  normalizeRegex,
  isHttpsUrl,
  MAX_BLOCKLIST_URLS,
  BLOCKLIST_ENTRY_LIMIT,
} from '../validate.js';

const FORMS = [
  {
    id: 'tlds',
    key: 'tld',
    title: 'Blocked TLDs',
    hint: 'Stops any query whose last label matches — the whole zone is off limits.',
    invalid: 'One label only, e.g. “zip”. Use a rule for “co.uk”.',
    placeholder: 'zip',
    empty: 'Add a suffix like “xyz” to start stopping queries.',
    addLabel: 'TLD',
    normalize: normalizeTld,
    on: () => state.settings?.tldBlock,
    kicker: 'TLD blocking is switched off in Settings.',
  },
  {
    id: 'keywords',
    key: 'keyword',
    title: 'Blocked keywords',
    hint: 'Stops a query when any label contains this text.',
    invalid: 'Lowercase letters, digits, dots and dashes only, at least 4 characters.',
    placeholder: 'doubleclick',
    empty: 'Add a fragment like “doubleclick” to start stopping queries.',
    addLabel: 'keyword',
    normalize: normalizeKeyword,
    on: () => state.settings?.keywordBlock,
    kicker: 'Keyword blocking is switched off in Settings.',
  },
  {
    id: 'regex',
    key: 'regex',
    title: 'Regex rules',
    hint: 'Stops any query whose name matches the pattern (matched against the full lowercase name).',
    invalid: 'A compileable pattern, 4–128 characters, no whitespace.',
    placeholder: 'cdn\\d+\\.example\\.com',
    empty: 'Add a pattern like “cdn\\d+\\.example\\.com” to start stopping queries.',
    addLabel: 'regex',
    normalize: normalizeRegex,
    on: () => state.settings?.regexBlock,
  },
];

const draft = ref({ tld: '', keyword: '', regex: '' });
const blDraft = ref('');

const items = (id) => (id === 'tlds' ? state.tlds : id === 'regex' ? state.regex : state.keywords);
const typed = (form) => draft.value[form.key].trim();
const stored = (form) => form.normalize(typed(form));
const problem = (form) => (typed(form) && !stored(form) ? form.invalid : '');

async function add(form) {
  const value = stored(form);
  if (!value) return;
  try {
    await runOp(`lists.${form.key}.add`, {
      verb: t('Add {x}').replace('{x}', form.addLabel),
      ok: (r) => (r.added ? t('{d} added').replace('{d}', value) : t('{d} was already on the list').replace('{d}', value)),
      undo: async () => {
        await api.removeItem(form.id, value);
        await loadLists();
      },
      fn: async () => {
        const r = await api.addItem(form.id, value);
        await loadLists();
        return r;
      },
    });
    draft.value[form.key] = '';
  } catch { /* toast carries reason */ }
}

async function remove(form, value) {
  await runOp(`lists.${form.key}.del:${value}`, {
    verb: t('Remove from list'),
    ok: `${value} ${t('removed')}`,
    undo: async () => {
      await api.addItem(form.id, value);
      await loadLists();
    },
    fn: async () => {
      await api.removeItem(form.id, value);
      await loadLists();
      return value;
    },
  }).catch(() => {});
}

// ---- blocklist subscriptions

const blocklist = computed(() => state.blocklist);
const subs = computed(() => blocklist.value?.subscriptions ?? []);
const customSubs = computed(() => blocklist.value?.customSubscriptions ?? []);
const blTotal = computed(() => blocklist.value?.total ?? 0);
const blMax = computed(() => blocklist.value?.maxUrls ?? MAX_BLOCKLIST_URLS);
const blLimit = computed(() => blocklist.value?.entryLimit ?? BLOCKLIST_ENTRY_LIMIT);
const overLimit = computed(() => blTotal.value > blLimit.value);
const pending = computed(() => Boolean(blocklist.value?.pending));
const unlimited = computed(() => Number(blMax.value) >= 10_000);

const currentPreset = computed(() => blocklist.value?.preset || '');
const categories = computed(() => blocklist.value?.categories || {
  nsfw: false,
  social: false,
  gambling: false,
  doh: false,
  dyndns: false,
  hoster: false,
});

const PRESETS = [
  { id: 'light', label: 'Light', tone: 'from-emerald-500' },
  { id: 'pro', label: 'Pro', tone: 'from-lime-500' },
  { id: 'pro-plus', label: 'Pro Plus', tone: 'from-amber-500' },
  { id: 'ultimate', label: 'Ultimate', tone: 'from-red-500' },
];

const CATEGORY_FLAGS = {
  nsfw: 'blocklistNsfw',
  social: 'blocklistSocial',
  gambling: 'blocklistGambling',
  doh: 'blocklistDoh',
  dyndns: 'blocklistDynDns',
  hoster: 'blocklistHoster',
};

async function selectPreset(p) {
  await runOp('lists.blocklist.preset', {
    verb: t('Select main list'),
    ok: () => t('Saved'),
    fn: async () => {
      await api.saveSettings({ blocklistPreset: p });
      await loadBlocklists();
    },
  }).catch(() => {});
}

async function toggleCategory(cat, val) {
  const flag = CATEGORY_FLAGS[cat];
  await runOp(`lists.blocklist.cat.${cat}`, {
    verb: `${val ? t('Enable') : t('Disable')} ${cat}`,
    ok: () => t('Saved'),
    fn: async () => {
      await api.saveSettings({ [flag]: val });
      await loadBlocklists();
    },
  }).catch(() => {});
}

const blProblem = computed(() => {
  const v = blDraft.value.trim();
  if (!v) return '';
  if (!isHttpsUrl(v)) return t('Needs an https:// URL — the worker fetches the list over https.');
  if (customSubs.value.some((s) => s.url === v)) return t('That blocklist is already subscribed.');
  if (subs.value.some((s) => s.url === v)) return t('that URL is already included by the current preset or switch');
  return '';
});
const blCanAdd = computed(() => isHttpsUrl(blDraft.value.trim()) && !blProblem.value);

async function addBlocklist() {
  const url = blDraft.value.trim();
  if (!blCanAdd.value) return;
  try {
    await runOp('lists.blocklist.add', {
      verb: t('Add custom blocklist'),
      ok: () => t('Saved'),
      undo: async () => {
        await api.removeBlocklist(url);
        await loadBlocklists();
      },
      fn: async () => {
        const r = await api.addBlocklist(url);
        await loadBlocklists();
        return r;
      },
    });
    blDraft.value = '';
  } catch { /* toast carries reason */ }
}

async function removeBlocklist(url) {
  await runOp(`lists.blocklist.del:${url}`, {
    verb: t('Remove blocklist'),
    ok: t('Blocklist removed'),
    undo: async () => {
      await api.addBlocklist(url);
      await loadBlocklists();
    },
    fn: async () => {
      await api.removeBlocklist(url);
      await loadBlocklists();
      return url;
    },
  }).catch(() => {});
}

async function reloadBlocklists() {
  await runOp('lists.blocklist.reload', {
    verb: t('Rebuild blocklists'),
    ok: t('Blocklists rebuilt'),
    fn: async () => {
      await api.reloadBlocklists();
      await loadBlocklists();
    },
  }).catch(() => {});
}

async function resetWorker() {
  const pw = window.prompt(
    t('Wipes settings, routes and custom rules on the worker.') + '\n' +
    t('Deployment variables and the query log stay.') + '\n\n' +
    t('Dashboard password:')
  );
  if (pw === null) return;
  await runOp('lists.resetWorker', {
    verb: t('Reset worker'),
    ok: t('Worker reset — settings and custom rules cleared'),
    fn: async () => {
      const r = await api.resetWorker(pw);
      await boot();
      return r;
    },
  }).catch(() => {});
}
</script>

<template>
  <div class="space-y-6">
    <div>
      <h1 class="text-[21px] font-semibold tracking-tight">{{ t('Filter lists') }}</h1>
      <p class="hint mt-1">{{ t('Block ads, trackers, malware and other stuff') }}</p>
    </div>

    <section class="panel overflow-hidden">
      <div class="px-5 py-4 border-b border-line flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 class="text-[15px] font-medium">{{ t('Blocklist subscriptions') }}</h2>
        <span class="st text-[12.5px] text-muted">
          {{ subs.length }} {{ t('listed') }}
          <template v-if="!unlimited">/{{ blMax }}</template>
          <template v-if="blocklist?.totalExceptions">
            · {{ blocklist.totalExceptions.toLocaleString() }} exceptions
          </template>
        </span>
        <AppButton
          small
          busy-key="lists.blocklist.reload"
          class="ml-auto"
          @click="reloadBlocklists"
        >
          {{ t('Build now') }}
        </AppButton>
      </div>

      <div class="px-5 py-4 space-y-5">
        <p v-if="pending" class="st text-[12.5px] text-beacon" role="status">
          {{ t('Saved. Changes apply on schedule, or use Build now.') }}
        </p>

        <fieldset class="border-0 p-0 m-0">
          <legend class="sr-only">{{ t('Main list') }}</legend>
          <div class="relative pt-4">
            <div
              class="absolute left-0 right-0 top-1 h-1.5 rounded-full bg-[linear-gradient(90deg,#22c55e_0%,#84cc16_28%,#eab308_56%,#f97316_78%,#ef4444_100%)]"
              aria-hidden="true"
            />
            <div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <label
                v-for="p in PRESETS"
                :key="p.id"
                class="relative inline-flex min-h-10 cursor-pointer select-none flex-col items-center justify-center rounded-md border px-2 py-2 text-center transition-colors"
                :class="[
                  currentPreset === p.id
                    ? 'border-beacon bg-beacon/10 text-ink'
                    : 'border-line text-muted hover:border-muted/60',
                  state.ops['lists.blocklist.preset'] && 'pointer-events-none opacity-70'
                ]"
              >
                <input
                  type="radio"
                  name="mainList"
                  :value="p.id"
                  :checked="currentPreset === p.id"
                  :disabled="state.ops['lists.blocklist.preset']"
                  class="sr-only"
                  @change="selectPreset(p.id)"
                />
                <span class="st text-[13px] font-medium">{{ p.label }}</span>
              </label>
            </div>
          </div>
          <p class="hint mt-2 text-right">{{ t('more aggressive leads to more problems') }}</p>
        </fieldset>

        <fieldset class="border-0 p-0 m-0 border-t border-line/70 pt-4">
          <legend class="sr-only">{{ t('Additional lists') }}</legend>
          <h3 class="text-[14px] font-medium">{{ t('Additional lists') }}</h3>
          <div class="mt-3 space-y-3">
            <ToggleSwitch
              :model-value="categories.nsfw"
              :label="t('NSFW')"
              :effect="t('Blocks adult content domains.')"
              :busy-key="'lists.blocklist.cat.nsfw'"
              @update:model-value="toggleCategory('nsfw', $event)"
            />
            <ToggleSwitch
              :model-value="categories.social"
              :label="t('Social Networks')"
              :effect="t('Blocks major social media platforms.')"
              :busy-key="'lists.blocklist.cat.social'"
              @update:model-value="toggleCategory('social', $event)"
            />
            <ToggleSwitch
              :model-value="categories.gambling"
              :label="t('Gambling')"
              :effect="t('Blocks gambling and betting sites.')"
              :busy-key="'lists.blocklist.cat.gambling'"
              @update:model-value="toggleCategory('gambling', $event)"
            />
            <ToggleSwitch
              :model-value="categories.doh"
              :label="t('Encrypted DNS bypass')"
              :effect="t('Blocks DNS-over-HTTPS and DNS-over-TLS endpoints that can bypass the resolver.')"
              :busy-key="'lists.blocklist.cat.doh'"
              @update:model-value="toggleCategory('doh', $event)"
            />
            <ToggleSwitch
              :model-value="categories.dyndns"
              :label="t('Dynamic DNS')"
              :effect="t('Blocks common dynamic DNS hostnames and providers.')"
              :busy-key="'lists.blocklist.cat.dyndns'"
              @update:model-value="toggleCategory('dyndns', $event)"
            />
            <ToggleSwitch
              :model-value="categories.hoster"
              :label="t('Free website hosting')"
              :effect="t('Blocks free hosting platforms often used for scams or redirects.')"
              :busy-key="'lists.blocklist.cat.hoster'"
              @update:model-value="toggleCategory('hoster', $event)"
            />
          </div>
        </fieldset>
      </div>

      <div class="px-5 py-3 border-t border-line flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p class="hint st">
          {{ blTotal.toLocaleString() }} {{ t('entries held in memory') }}
        </p>
        <div class="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <p v-if="overLimit" class="st text-[12.5px] text-block" role="alert">
            {{ t('More than {n} entries — the free plan can run the isolate out of memory.').replace('{n}', blLimit.toLocaleString()) }}
          </p>
          <AppButton
            small
            busy-key="lists.resetWorker"
            :title="t('Wipe settings, routes and custom rules on the worker — the last resort when it can no longer answer the dashboard.')"
            @click="resetWorker"
          >
            {{ t('Reset worker') }}
          </AppButton>
        </div>
      </div>
    </section>

    <section class="panel overflow-hidden">
      <div class="px-5 py-4 border-b border-line">
        <h2 class="text-[15px] font-medium">{{ t('Custom blocklists') }}</h2>
        <p class="hint mt-1">{{ t('Each subscription is fetched over https and merged in memory; the union answers every query.') }}</p>
      </div>

      <div class="px-5 py-4">
        <p v-if="pending" class="mb-3 st text-[12.5px] text-beacon" role="status">
          {{ t('Saved. Changes apply on schedule, or use Build now.') }}
        </p>

        <form class="flex flex-wrap items-center gap-2.5" @submit.prevent="addBlocklist">
          <input
            v-model="blDraft"
            @input="blDraft = $event.target.value"
            type="url"
            class="field flex-1 min-w-[220px] st"
            placeholder="https://example.com/my-list.txt"
            :aria-label="t('Blocklist URL to subscribe')"
            autocapitalize="none"
            spellcheck="false"
            :aria-invalid="Boolean(blProblem)"
          />
          <AppButton
            variant="solid"
            type="submit"
            busy-key="lists.blocklist.add"
            :disabled="!blCanAdd"
          >
            {{ t('Add') }}
          </AppButton>
        </form>

        <p class="hint mt-2.5" :class="blProblem && 'text-block'" aria-live="polite">
          {{ blProblem || t('Needs an https:// URL — the worker fetches the list over https.') }}
        </p>

        <div v-if="customSubs.length" class="mt-4 divide-y divide-line/70">
          <div
            v-for="s in customSubs"
            :key="s.url"
            class="py-3 flex flex-wrap items-baseline gap-x-3 gap-y-1"
          >
            <div class="min-w-0 flex-1">
              <span class="st text-[13px] break-all" :title="s.url">{{ s.url }}</span>
            </div>
            <div class="flex items-baseline gap-3 text-[12.5px] text-muted st">
              <span>{{ s.entries.toLocaleString() }} {{ t('entries') }}</span>
              <span v-if="s.exceptions">· {{ s.exceptions.toLocaleString() }} {{ t('except.') }}</span>
              <span v-if="s.error" class="text-block" :title="s.error">· {{ s.error }}</span>
            </div>
            <ConfirmButton
              small
              :label="t('Remove')"
              :armed-label="t('Confirm?')"
              :busy-key="`lists.blocklist.del:${s.url}`"
              @confirm="removeBlocklist(s.url)"
            />
          </div>
        </div>

        <p v-else class="hint mt-3">{{ t('No custom blocklists.') }}</p>
      </div>
    </section>

    <section
      v-for="form in FORMS"
      :key="form.id"
      class="panel overflow-hidden"
    >
      <div class="px-5 py-4 border-b border-line flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 class="text-[15px] font-medium">{{ t(form.title) }}</h2>
        <span class="st text-[12.5px] text-muted">{{ items(form.id).length }} {{ t('listed') }}</span>
        <button
          v-if="!form.on()"
          type="button"
          class="ml-auto text-[13px] text-beacon underline underline-offset-2"
          @click="setRoute('settings')"
        >
          {{ t(form.kicker) }}
        </button>
      </div>

      <div class="px-5 py-4">
        <form class="flex flex-wrap items-center gap-2.5" @submit.prevent="add(form)">
          <input
            v-model="draft[form.key]"
            @input="draft[form.key] = $event.target.value"
            type="text"
            class="field flex-1 min-w-[160px] st"
            :placeholder="form.placeholder"
            :aria-label="t('New entry for {x}').replace('{x}', t(form.title))"
            autocapitalize="none"
            spellcheck="false"
            :aria-invalid="Boolean(problem(form))"
          />
          <AppButton
            variant="solid"
            type="submit"
            :busy-key="`lists.${form.key}.add`"
            :disabled="!stored(form)"
          >
            {{ t('Add') }}
          </AppButton>
        </form>

        <p class="hint mt-2.5" :class="problem(form) && 'text-block'" aria-live="polite">
          {{ problem(form) || t(form.hint) }}
        </p>

        <div v-if="items(form.id).length" class="mt-4 flex flex-wrap gap-2">
          <button
            v-for="item in items(form.id)"
            :key="item"
            type="button"
            class="group inline-flex items-center gap-1.5 rounded border border-line bg-raised pl-2.5 pr-1.5 h-7 st text-[12.5px] hover:border-block/60 transition-colors focus-visible:outline-2 focus-visible:outline-beacon"
            :disabled="state.ops[`lists.${form.key}.del:${item}`]"
            :aria-label="t('Remove {v} from {x}').replace('{v}', item).replace('{x}', t(form.title))"
            @click="remove(form, item)"
          >
            <span v-if="state.ops[`lists.${form.key}.del:${item}`]" class="block w-2.5 h-2.5 rounded-full border-2 border-beacon border-t-transparent spin" aria-hidden="true" />
            {{ item }}
            <svg class="w-3 h-3 text-muted group-hover:text-block" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
            </svg>
          </button>
        </div>

        <p v-else class="hint mt-3">
          {{ t('Empty.') }} {{ t(form.empty) }}
        </p>
      </div>
    </section>
  </div>
</template>
