# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](http://keepachangelog.com/en/1.0.0/) and this project adheres to [Semantic Versioning](http://semver.org).

## [v2.4.6](https://github.com/ansidev/awesome-nuxt/compare/v2.4.5...v2.4.6) (2026-12-30)

Full Changelog: [v2.4.5...v2.4.6](https://github.com/ansidev/awesome-nuxt/compare/v2.4.5...v2.4.6)

## [v2.4.5](https://github.com/ansidev/awesome-nuxt/compare/v2.4.4...v2.4.5) (2026-12-30)

### Bug Fixes

- **ci:** handle Dependabot PRs in clone policy and Netlify deploys

Full Changelog: [v2.4.4...v2.4.5](https://github.com/ansidev/awesome-nuxt/compare/v2.4.4...v2.4.5)

## [v2.4.4](https://github.com/ansidev/awesome-nuxt/compare/v2.4.3...v2.4.4) (2026-12-30)

### Bug Fixes

- **ci:** restrict Netlify deploys to same-repository PR heads

Full Changelog: [v2.4.3...v2.4.4](https://github.com/ansidev/awesome-nuxt/compare/v2.4.3...v2.4.4)

## [v2.4.3](https://github.com/ansidev/awesome-nuxt/compare/v2.4.2...v2.4.3) (2026-12-30)

### Bug Fixes

- **ci:** skip Netlify deploys for fork pull requests

Full Changelog: [v2.4.2...v2.4.3](https://github.com/ansidev/awesome-nuxt/compare/v2.4.2...v2.4.3)

## [v2.4.2](https://github.com/ansidev/awesome-nuxt/compare/v2.4.1...v2.4.2) (2026-12-28)

Full Changelog: [v2.4.1...v2.4.2](https://github.com/ansidev/awesome-nuxt/compare/v2.4.1...v2.4.2)

## [v2.4.1](https://github.com/ansidev/awesome-nuxt/compare/v2.4.0...v2.4.1) (2026-12-28)

### Bug Fixes

- **ci:** restore staged clone workflow outputs and checkout steps

Full Changelog: [v2.4.0...v2.4.1](https://github.com/ansidev/awesome-nuxt/compare/v2.4.0...v2.4.1)

## [v2.4.0](https://github.com/ansidev/awesome-nuxt/compare/v2.3.0...v2.4.0) (2026-12-28)

### Bug Fixes

- **ASN-2:** give the clone cherry-pick an explicit git identity

- **ci:** resolve review signals by PR head identity

- **ci:** hydrate staged PR context across jobs

- **ci:** run workflow stages in separate jobs

- **ci:** expose setup outputs to downstream jobs

- **ci:** check out scripts and use valid job expressions

### Documentations

- add nuxt-telegram-auth to community modules

Full Changelog: [v2.3.0...v2.4.0](https://github.com/ansidev/awesome-nuxt/compare/v2.3.0...v2.4.0)

## [v2.3.0](https://github.com/ansidev/awesome-nuxt/compare/v2.2.1...v2.3.0) (2026-12-05)

### Bug Fixes

- only delete PR branch and environment after merged into develop

- update GitHub workflows

- **deps:** regenerate pnpm lockfile

### Code Refactoring

- **github-actions:** replace the existing deploy GitHub actions with one GitHub action

### Documentations

- add dependency update implementation plans

- require pnpm build verification in all worktrees

- update dependency updates spec based on review feedback

- add dependency updates design spec

- **ASN-2:** mark validation task complete

### Features

- **ASN-1:** add approved PR preview deployments ([#415](https://github.com/ansidev/awesome-nuxt/issues/415))

- **ASN-2:** add label-triggered wake-up path for develop testability

- **ASN-2:** add fork PR clone deployment flow

- **github-actions:** add gitflow for GitHub actions

Full Changelog: [v2.2.1...v2.3.0](https://github.com/ansidev/awesome-nuxt/compare/v2.2.1...v2.3.0)

## [v2.2.1](https://github.com/ansidev/awesome-nuxt/compare/v2.2.0...v2.2.1) (2026-12-04)

### Reverts

- **ASN-1:** drop approved PR preview deployments ([#415](https://github.com/ansidev/awesome-nuxt/issues/415))

Full Changelog: [v2.2.0...v2.2.1](https://github.com/ansidev/awesome-nuxt/compare/v2.2.0...v2.2.1)

## [v2.2.0](https://github.com/ansidev/awesome-nuxt/compare/v2.1.4...v2.2.0) (2026-11-16)

### Bug Fixes

- only delete PR branch and environment after merged into develop

- update GitHub workflows

- **deps:** regenerate pnpm lockfile

### Code Refactoring

- **github-actions:** replace the existing deploy GitHub actions with one GitHub action

### Documentations

- add dependency update implementation plans

- require pnpm build verification in all worktrees

- update dependency updates spec based on review feedback

- add dependency updates design spec

### Features

- **ASN-1:** add approved PR preview deployments ([#415](https://github.com/ansidev/awesome-nuxt/issues/415))

- **github-actions:** add gitflow for GitHub actions

Full Changelog: [v2.1.4...v2.2.0](https://github.com/ansidev/awesome-nuxt/compare/v2.1.4...v2.2.0)

## [v2.1.4](https://github.com/ansidev/awesome-nuxt/compare/v2.1.3...v2.1.4) (2026-08-06)

### Bug Fixes

- **deps:** regenerate pnpm lockfile

Full Changelog: [v2.1.3...v2.1.4](https://github.com/ansidev/awesome-nuxt/compare/v2.1.3...v2.1.4)

## [v2.1.3](https://github.com/ansidev/awesome-nuxt/compare/v2.1.2...v2.1.3) (2026-08-05)

### Bug Fixes

- only delete PR branch and environment after merged into develop

- update GitHub workflows

### Code Refactoring

- **github-actions:** replace the existing deploy GitHub actions with one GitHub action

### Documentations

- add dependency update implementation plans

- require pnpm build verification in all worktrees

- update dependency updates spec based on review feedback

- add dependency updates design spec

### Features

- **github-actions:** add gitflow for GitHub actions

### Dependencies

| Package                             | Version                             |
| ----------------------------------- | ----------------------------------- |
| `@vuepress/bundler-vite`            | `^2.0.0-rc.19` `->` `^2.0.0-rc.26`  |
| `@vuepress/client`                  | `^2.0.0-rc.19` `->` `^2.0.0-rc.26`  |
| `@vuepress/plugin-docsearch`        | `^2.0.0-rc.67` `->` `^2.0.0-rc.125` |
| `@vuepress/plugin-git`              | `^2.0.0-rc.66` `->` `^2.0.0-rc.125` |
| `@vuepress/plugin-google-analytics` | `^2.0.0-rc.66` `->` `^2.0.0-rc.125` |
| `@vuepress/plugin-pwa`              | `^2.0.0-rc.66` `->` `^2.0.0-rc.125` |
| `@vuepress/theme-default`           | `^2.0.0-rc.66` `->` `^2.0.0-rc.125` |
| `markdownlint-cli2`                 | `^0.16.0` `->` `^0.22.0`            |
| `sass-embedded`                     | `^1.83.0` `->` `^1.98.0`            |
| `vue`                               | `^3.5.13` `->` `^3.5.30`            |
| `vuepress`                          | `^2.0.0-rc.19` `->` `^2.0.0-rc.26`  |

Full Changelog: [v2.1.2...v2.1.3](https://github.com/ansidev/awesome-nuxt/compare/v2.1.2...v2.1.3)

## [v2.1.2](https://github.com/ansidev/awesome-nuxt/compare/v2.1.1...v2.1.2) (2024-12-25)

### Bug Fixes

- **Static site generator:** Upgrade VuePress and its plugins.

### Dependencies

| Package                             | Version                           |
| ----------------------------------- | --------------------------------- |
| `@vuepress/bundler-vite`            | `^2.0.0-rc.19`                    |
| `@vuepress/client`                  | `^2.0.0-rc.19`                    |
| `@vuepress/plugin-docsearch`        | `^2.0.0-rc.0` `->` `^2.0.0-rc.67` |
| `@vuepress/plugin-git`              | `^2.0.0-rc.0` `->` `^2.0.0-rc.66` |
| `@vuepress/plugin-google-analytics` | `^2.0.0-rc.0` `->` `^2.0.0-rc.66` |
| `@vuepress/plugin-pwa`              | `^2.0.0-rc.0` `->` `^2.0.0-rc.66` |
| `sass-embedded`                     | `^1.83.0`                         |
| `vuepress`                          | `^2.0.0-rc.0` `->` `^2.0.0-rc.19` |

Full Changelog: [v2.1.1...v2.1.2](https://github.com/ansidev/awesome-nuxt/compare/v2.1.1...v2.1.2)

## [v2.1.1](https://github.com/ansidev/awesome-nuxt/compare/v2.1.0...v2.1.1) (2024-12-24)

### Dependencies

| Package                             | Version                             |
| ----------------------------------- | ----------------------------------- |
| `@vuepress/plugin-docsearch`        | `^2.0.0-beta.60` `->` `^2.0.0-rc.0` |
| `@vuepress/plugin-git`              | `^2.0.0-beta.60` `->` `^2.0.0-rc.0` |
| `@vuepress/plugin-google-analytics` | `^2.0.0-beta.60` `->` `^2.0.0-rc.0` |
| `@vuepress/plugin-pwa`              | `^2.0.0-beta.60` `->` `^2.0.0-rc.0` |
| `markdownlint-cli2`                 | `^0.11.0` `->` `^0.16.0`            |
| `vue`                               | `^3.3.2` `->` `^3.5.13`             |
| `vuepress`                          | `^2.0.0-beta.60` `->` `^2.0.0-rc.0` |
| `pnpm`                              | `^8.11.0` `->` `^9.15.1`            |

Full Changelog: [v2.1.0...v2.1.1](https://github.com/ansidev/awesome-nuxt/compare/v2.1.0...v2.1.1)

## [v2.1.0](https://github.com/ansidev/awesome-nuxt/compare/v2.0.6...v2.1.0) (2023-12-03)

### Bug Fixes

- **github-workflow:** update Node version

- **github-workflow:** adjust trigger deploy condition

### Features

- **renovate:** update renovate config

- **github-workflow:** automate deploying site to Netlify

Full Changelog: [v2.0.6...v2.1.0](https://github.com/ansidev/awesome-nuxt/compare/v2.0.6...v2.1.0)

## [v2.0.6](https://github.com/ansidev/awesome-nuxt/compare/v2.0.5...v2.0.6) (2023-06-07)

### Bug Fixes

- **action:** apply reusable GitHub Actions for building and deploying site

- **action:** fix actionlint reports

### Others

- **deps:** update `pnpm` to `v8.6.1`

Full Changelog: [v2.0.5...v2.0.6](https://github.com/ansidev/awesome-nuxt/compare/v2.0.5...v2.0.6)

## [v2.0.5](https://github.com/ansidev/awesome-nuxt/compare/v2.0.4...v2.0.5) (2023-05-16)

### Content

- [ADDED] New open-source website: https://vue-ecom.vercel.app/

### Bug Fixes

- **syntax:** correct Markdown syntax

### Dependencies

| Package             | Version                 |
| ------------------- | ----------------------- |
| `markdownlint-cli2` | `^0.6.0` `->` `^0.7.1`  |
| `vue`               | `^3.2.47` `->` `^3.3.2` |
| `pnpm`              | `^8.1.0` `->` `^8.5.1`  |

Full Changelog: [v2.0.4...v2.0.5](https://github.com/ansidev/awesome-nuxt/compare/v2.0.4...v2.0.5)

## [v2.0.4](https://github.com/ansidev/awesome-nuxt/compare/v2.0.3...v2.0.4) (2023-03-30)

### Documentation

- **readme**: update README.md

### Dependencies

- **package-manager**: update minimum pnpm version to v8.1.0

Full Changelog:
[v2.0.3...v2.0.4](https://github.com/ansidev/awesome-nuxt/compare/v2.0.3...v2.0.4)

## [v2.0.3](https://github.com/ansidev/awesome-nuxt/compare/v2.0.2...v2.0.3) (2023-03-27)

### Bug Fixes

- **workflow-deploy:** wrong github token

Full Changelog: [v2.0.2...v2.0.3](https://github.com/ansidev/awesome-nuxt/compare/v2.0.2...v2.0.3)

## [v2.0.2](https://github.com/ansidev/awesome-nuxt/compare/v2.0.1...v2.0.2) (2023-03-27)

### Bug Fixes

- **taskfile:** update to version 20230327_01

- **workflow-deploy:** use personal access token

Full Changelog: [v2.0.1...v2.0.2](https://github.com/ansidev/awesome-nuxt/compare/v2.0.1...v2.0.2)

## [v2.0.1](https://github.com/ansidev/awesome-nuxt/compare/v2.0.0...v2.0.1) (2023-02-16)

### Bug Fixes

- **changelog:** correct repository URL

- **github-actions:** split build and deploy into two workflows

Full Changelog: [v2.0.0...v2.0.1](https://github.com/ansidev/awesome-nuxt/compare/v2.0.0...v2.0.1)

## [v2.0.0](https://github.com/ansidev/awesome-nuxt/compare/v1.0.0...v2.0.0) (2023-02-16)

### Features

- **Static site generator:** Upgrade VuePress and its plugins.
- **Package manager:** Migrate from Yarn to PNPM.
- **Tasks**: Added task files for automation.
- **Deployment**: Updated the workflow for deploying site.

### BREAKING CHANGES

- **Dependency:** Migrate from [markdownlint](https://github.com/DavidAnson/markdownlint) to [markdownlint-cli2](https://github.com/DavidAnson/markdownlint-cli2)

Full Changelog: [v1.0.0...v2.0.0](https://github.com/ansidev/awesome-nuxt/compare/v1.0.0...v2.0.0)

## v1.0.0 (2023-02-16)

### Features

- **Package manager**: Yarn v2+.
- **Static site generator**: VuePress v2.
- **Site search service**: Algolia.
- **Site analytic service**: Google Analytics.
- **Release:** GitHub Actions + Gitflow.
- **Deployment:** GitHub Pages + Netlify.

Full Changelog: [v1.0.0](https://github.com/ansidev/awesome-nuxt/commits/v1.0.0)
