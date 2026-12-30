import { cp } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RsbuildConfig } from '@rsbuild/core';
import type { RspressPlugin, UserConfig } from '@rspress/core';
import { i18nTexts } from '../runtime/i18n';
import { DATA_DIR } from '../runtime/paths';
import type { LogIndex } from '../runtime/types';
import { collectGitData } from './collect';
import { changesMarkdown, type LlmsChangesPage, routeMdFile, rsbuildPluginLlms } from './llms';
import { type GitDiffPluginOptions, type ResolvedOptions, resolveOptions } from './options';
import { listScopes, type Scope, scopedRoutePath, scopeKey, type SiteLayout } from './scope';
import { rehypeSourceLines, remarkCodeLines } from './sourceLines';

export type {
  CommitMessageMode,
  GitDiffPluginOptions,
  PageHistoryEntry,
  PageHistoryOptions,
} from './options';

const PLUGIN_NAME = 'rspress-plugin-git-diff';

const runtimeDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runtime');
// Where the data files are written before Rsbuild copies them into the output.
const cacheDir = path.join(process.cwd(), 'node_modules', '.cache', PLUGIN_NAME);

export function pluginGitDiff(userOptions: GitDiffPluginOptions = {}): RspressPlugin {
  const options = resolveOptions(userOptions);
  // Route of every page under the docs root, keyed by absolute file path. Filled
  // when routes are generated, which is before Markdown is compiled and before
  // the build starts.
  const pageRoutes = new Map<string, string>();
  const pageRouteOf = (file: string) => pageRoutes.get(path.normalize(file));
  // The recent changes pages, set by `addPages`, and what `beforeBuild` reads
  // for them; `llms.txt` is written later, during the build.
  let changesPages: { routePath: string; scope: Scope }[] = [];
  let logs = new Map<string, LogIndex>();
  let base = '/';
  const llmsChangesPages = (): LlmsChangesPage[] =>
    changesPages.map(({ routePath, scope }) => ({
      routePath,
      mdFile: routeMdFile(routePath),
      markdown: options.changesInLlms
        ? changesMarkdown(
            changesTitle(scope, options),
            logs.get(scopeKey(scope)) ?? { commits: [] },
            scope.lang,
            base,
          )
        : undefined,
    }));

  // Rspress reads this after `beforeBuild`, which sets how the data reaches the
  // site.
  const builderConfig: RsbuildConfig = {
    plugins: [rsbuildPluginLlms(llmsChangesPages, () => base)],
  };

  return {
    name: PLUGIN_NAME,
    globalUIComponents: [
      path.join(runtimeDir, 'PageDiff.js'),
      ...(options.pageHistory
        ? [
            [
              path.join(runtimeDir, 'PageHistory.js'),
              {
                entries: options.pageHistory.entries,
                maxRevisions: options.maxPageRevisions,
                maxDiffLines: options.maxDiffLines,
              },
            ] as [string, object],
          ]
        : []),
    ],
    globalStyles: path.join(runtimeDir, 'style.css'),
    markdown: {
      remarkPlugins: [[remarkCodeLines, { pageRouteOf }]],
      rehypePlugins: [[rehypeSourceLines, { pageRouteOf }]],
    },
    builderConfig,

    i18nSource(source) {
      return { ...source, ...i18nTexts };
    },

    addPages(config) {
      const layout = siteLayout(config);
      changesPages = listScopes(layout).map((scope) => ({
        routePath: scopedRoutePath(scope, layout, options.changesRoutePath),
        scope,
      }));
      return changesPages.map(({ routePath, scope }) => ({
        routePath,
        content: changesPageContent(scope, options),
      }));
    },

    routeGenerated(routeMeta) {
      pageRoutes.clear();
      for (const route of routeMeta) {
        // Pages added by plugins, such as the recent changes pages, live outside
        // the docs root and have no git history.
        if (!route.relativePath.startsWith('..')) {
          pageRoutes.set(path.normalize(route.absolutePath), route.routePath);
        }
      }
    },

    async beforeBuild(config, isProd) {
      base = config.base ?? '/';
      // The dev server serves the data from memory, so Rsbuild copies it there.
      // A build copies the files itself after Rsbuild is done: through Rsbuild,
      // every file would be held in memory, which on a site with a long history
      // costs gigabytes.
      builderConfig.environments = isProd
        ? undefined
        : { web: { output: { copy: [{ from: cacheDir, to: DATA_DIR }] } } };
      logs = await collectGitData({
        docsDir: path.resolve(config.root ?? 'docs'),
        routes: pageRoutes,
        layout: siteLayout(config),
        options,
        outDir: cacheDir,
        warn: (message) => console.warn(`[${PLUGIN_NAME}] ${message}`),
        // For measuring large sites; see the publishing guide.
        stats: process.env.RSPRESS_GIT_DIFF_STATS
          ? (message) => console.log(`[${PLUGIN_NAME}] ${message}`)
          : undefined,
      });
    },

    async afterBuild(config, isProd) {
      if (isProd) {
        const outDir = path.resolve(config.outDir ?? 'doc_build');
        await cp(cacheDir, path.join(outDir, DATA_DIR), { recursive: true });
      }
    },
  };
}

/** The MDX source of the recent changes page of one scope. */
function changesPageContent(scope: Scope, options: ResolvedOptions): string {
  const title = changesTitle(scope, options);
  const component = path.join(runtimeDir, 'GitDiffLog.js');
  return [
    '---',
    `title: ${JSON.stringify(title)}`,
    // The diffs need the full width; the page has no outline to show.
    'pageType: doc-wide',
    'outline: false',
    '---',
    '',
    `import GitDiffLog from ${JSON.stringify(component)};`,
    '',
    `# ${title}`,
    '',
    // Without a Markdown version, the button of Rspress would copy the 404 page.
    ...(options.changesInLlms ? [] : ['<div className="rp-git-diff-no-markdown" />', '']),
    `<GitDiffLog scope=${JSON.stringify(scopeKey(scope))} maxDiffLines={${options.maxDiffLines}} />`,
    '',
  ].join('\n');
}

function changesTitle(scope: Scope, options: ResolvedOptions): string {
  return options.changesTitle[scope.lang] ?? options.changesTitle.en;
}

function siteLayout(config: UserConfig): SiteLayout {
  const locales = config.locales ?? config.themeConfig?.locales ?? [];
  return {
    versions: config.multiVersion?.versions ?? [],
    defaultVersion: config.multiVersion?.default ?? '',
    langs: locales.map((locale) => locale.lang),
    defaultLang: config.lang ?? '',
  };
}
