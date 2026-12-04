# Third-party notices

| Material                               | Retained notice                                                                                 |
| -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Studio UI primitives (shadcn/ui)       | apps/qa-studio/src/ui/SHADCN-LICENSE.txt (MIT); src/ui/SHADCN-LICENSE.txt in the Studio package |
| Geist test fonts                       | Adjacent LICENSE.txt (SIL OFL)                                                                  |
| Bundled dependencies and runtime fonts | Dependency package LICENSE/NOTICE files inside the Studio runtime archive                       |
| rrweb report runtime                   | Inline legal notices in the generated report bundle                                             |
| CTRF 0.3.0 test schema                 | apps/qa/fixtures/ctrf/LICENSE.txt (MIT)                                                         |

Registry dependencies retain their respective licenses. Synthetic media reproduction steps are recorded in
apps/qa/docs/public-fixtures.md. Installed dependency inventory is provided as
CycloneDX SBOM evidence alongside release artifacts.

The stage uses the unmodified [`@axe-core/playwright` 4.14.0 wrapper](https://github.com/dequelabs/axe-core-npm/tree/2375f7f5523a2accaeef91a3cb12e30a46e7fbea/packages/playwright)
and its [`axe-core` 4.14.x engine](https://github.com/dequelabs/axe-core). Both registry
packages include their [Mozilla Public License, version 2.0](https://www.mozilla.org/MPL/2.0/) notices.
