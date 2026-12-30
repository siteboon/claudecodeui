# Changelog

All notable changes to CloudCLI UI will be documented in this file.


## [1.37.15](https://github.com/siteboon/claudecodeui/compare/v1.37.14...v1.37.15) (2026-12-27)

### New Features

* **chat:** say what to do instead when denying a tool ([#2076](https://github.com/siteboon/claudecodeui/issues/2076)) ([031cd43](https://github.com/siteboon/claudecodeui/commit/031cd438b338512f6375b597324d368efa592725)), closes [#1350](https://github.com/siteboon/claudecodeui/issues/1350)
* **chat:** stop all of a session's background tasks with one button ([#2084](https://github.com/siteboon/claudecodeui/issues/2084)) ([8e6abdc](https://github.com/siteboon/claudecodeui/commit/8e6abdc95e249dfdea80b8e5cc1782a5c8e388c6)), closes [#1592](https://github.com/siteboon/claudecodeui/issues/1592)
* **providers:** apply Claude's model restrictions to the model picker ([#2026](https://github.com/siteboon/claudecodeui/issues/2026)) ([1b1185c](https://github.com/siteboon/claudecodeui/commit/1b1185ce38ae877d48ac4ecc8ff404e627703ebf)), closes [#1794](https://github.com/siteboon/claudecodeui/issues/1794)
* **sidebar:** start a new session from the Conversations tab ([#2085](https://github.com/siteboon/claudecodeui/issues/2085)) ([8905aa0](https://github.com/siteboon/claudecodeui/commit/8905aa0c7d954f5e460b641364fd1d326e528078)), closes [#1686](https://github.com/siteboon/claudecodeui/issues/1686)

### Bug Fixes

* **chat:** follow a reply while it streams in ([#2007](https://github.com/siteboon/claudecodeui/issues/2007)) ([20d94e6](https://github.com/siteboon/claudecodeui/commit/20d94e63d41ed4612c891bb1aaf50aa1df40ae16)), closes [#1984](https://github.com/siteboon/claudecodeui/issues/1984) [#1633](https://github.com/siteboon/claudecodeui/issues/1633) [#1984](https://github.com/siteboon/claudecodeui/issues/1984)
* **chat:** leave screenshot data out of Claude tool results ([#2081](https://github.com/siteboon/claudecodeui/issues/2081)) ([2f4ba73](https://github.com/siteboon/claudecodeui/commit/2f4ba73ad42b741b881ad1cd92af41cc75f1debf)), closes [#1699](https://github.com/siteboon/claudecodeui/issues/1699)
* **chat:** say why "Fork from here" failed ([#2056](https://github.com/siteboon/claudecodeui/issues/2056)) ([cdcdd54](https://github.com/siteboon/claudecodeui/commit/cdcdd54066434dd113df226b73135144b28d4eaf)), closes [#2040](https://github.com/siteboon/claudecodeui/issues/2040)
* **chat:** start Codex chats in the permission mode saved in Settings ([#2075](https://github.com/siteboon/claudecodeui/issues/2075)) ([7d1afe7](https://github.com/siteboon/claudecodeui/commit/7d1afe7ba2512c6242e7593ab8a07992db7ddc79)), closes [#1263](https://github.com/siteboon/claudecodeui/issues/1263)
* **claude:** add Opus 5.6 and Sonnet 5.6 to the model picker ([#2054](https://github.com/siteboon/claudecodeui/issues/2054)) ([72913e4](https://github.com/siteboon/claudecodeui/commit/72913e4029475ee708a782122d1e05134a25a006)), closes [#2053](https://github.com/siteboon/claudecodeui/issues/2053)
* **claude:** run the model set in Claude settings for "Default" ([#2077](https://github.com/siteboon/claudecodeui/issues/2077)) ([86e34e2](https://github.com/siteboon/claudecodeui/commit/86e34e2d5b5aa4342664dcb9588c431055682ddc)), closes [#1543](https://github.com/siteboon/claudecodeui/issues/1543)
* **code-editor:** render TeX-style math delimiters in the Markdown preview ([#2078](https://github.com/siteboon/claudecodeui/issues/2078)) ([6decc25](https://github.com/siteboon/claudecodeui/commit/6decc254fc15e900b953967977ec198502e84966)), closes [#1385](https://github.com/siteboon/claudecodeui/issues/1385) [#1242](https://github.com/siteboon/claudecodeui/issues/1242)
* **sessions:** date a Claude session by its last turn, not the file time ([#2080](https://github.com/siteboon/claudecodeui/issues/2080)) ([8ab85e6](https://github.com/siteboon/claudecodeui/commit/8ab85e67647dfc4f5a622831ecb3028ab6defaf7)), closes [#2035](https://github.com/siteboon/claudecodeui/issues/2035)
* **sessions:** keep transcript rows that hold a Unicode line separator ([#2079](https://github.com/siteboon/claudecodeui/issues/2079)) ([c8a86d5](https://github.com/siteboon/claudecodeui/commit/c8a86d5fab85633d80ef4841e8a74bc0286e7008)), closes [#1002](https://github.com/siteboon/claudecodeui/issues/1002)
* **sessions:** limit a new session name by width, not only by words ([#2083](https://github.com/siteboon/claudecodeui/issues/2083)) ([7b6eedd](https://github.com/siteboon/claudecodeui/commit/7b6eedddcb3f20262958751c7600d16f60a1765f)), closes [#1869](https://github.com/siteboon/claudecodeui/issues/1869)
* **shell:** give the Paste button a field to paste into when it cannot read ([#2082](https://github.com/siteboon/claudecodeui/issues/2082)) ([3989967](https://github.com/siteboon/claudecodeui/commit/3989967efb2a5124a61e7b46d478d6e46c4e39a2)), closes [#2073](https://github.com/siteboon/claudecodeui/issues/2073)
* **shell:** paste several lines into the terminal as one paste ([#2055](https://github.com/siteboon/claudecodeui/issues/2055)) ([8e6ff91](https://github.com/siteboon/claudecodeui/commit/8e6ff911bd25a17aa5bd29902414fdfe109e0951)), closes [#1006](https://github.com/siteboon/claudecodeui/issues/1006)

## [1.37.14](https://github.com/siteboon/claudecodeui/compare/v1.37.13...v1.37.14) (2026-12-21)

### New Features

* **desktop:** connect to a self-hosted CloudCLI server by address ([#1998](https://github.com/siteboon/claudecodeui/issues/1998)) ([27d859f](https://github.com/siteboon/claudecodeui/commit/27d859ffbf0406376d19a2dc65346e88d22d115e)), closes [#940](https://github.com/siteboon/claudecodeui/issues/940)
* **file-tree:** make the per-file upload size limit configurable ([#2000](https://github.com/siteboon/claudecodeui/issues/2000)) ([19ea799](https://github.com/siteboon/claudecodeui/commit/19ea799255a49441b599e7a0bc7bcde3c4518464)), closes [#1057](https://github.com/siteboon/claudecodeui/issues/1057)
* **sessions:** name a chat started in CloudCLI after Claude's title ([#2024](https://github.com/siteboon/claudecodeui/issues/2024)) ([c4a178f](https://github.com/siteboon/claudecodeui/commit/c4a178f05ce1ea991c603cf500dac5c08ea14136)), closes [#1687](https://github.com/siteboon/claudecodeui/issues/1687)
* **settings:** let the user choose the font of chat messages ([#2025](https://github.com/siteboon/claudecodeui/issues/2025)) ([177f35f](https://github.com/siteboon/claudecodeui/commit/177f35fae33d06bb5ee4d8bb704333809ecfee7a)), closes [#1761](https://github.com/siteboon/claudecodeui/issues/1761)
* **system:** keep the computer awake while agents work (opt-in) ([#2001](https://github.com/siteboon/claudecodeui/issues/2001)) ([39ff5f0](https://github.com/siteboon/claudecodeui/commit/39ff5f0d21b1de1abd5f9cc1e7eadcec42c69fc9)), closes [#902](https://github.com/siteboon/claudecodeui/issues/902)

### Bug Fixes

* **chat:** keep each session's streamed text in its own transcript ([#2009](https://github.com/siteboon/claudecodeui/issues/2009)) ([c8c508b](https://github.com/siteboon/claudecodeui/commit/c8c508bfac61eb059c1c19ee79323cf83527dd1f)), closes [#1136](https://github.com/siteboon/claudecodeui/issues/1136) [#1387](https://github.com/siteboon/claudecodeui/issues/1387) [#1136](https://github.com/siteboon/claudecodeui/issues/1136)
* **chat:** name a missing project folder instead of "native binary not found" ([#1999](https://github.com/siteboon/claudecodeui/issues/1999)) ([5714889](https://github.com/siteboon/claudecodeui/commit/571488963a4460b9d718b1c1e51af68711b77862)), closes [#779](https://github.com/siteboon/claudecodeui/issues/779)
* **chat:** restore older history against the position it arrives at ([#2011](https://github.com/siteboon/claudecodeui/issues/2011)) ([62d3fa1](https://github.com/siteboon/claudecodeui/commit/62d3fa164ce05393e5e81e2c4b7c69304bb994c4)), closes [#1574](https://github.com/siteboon/claudecodeui/issues/1574)
* **chat:** show a sent message once when the browser and server clocks disagree ([#2010](https://github.com/siteboon/claudecodeui/issues/2010)) ([cd55788](https://github.com/siteboon/claudecodeui/commit/cd55788c42a1d3c1aa57ed9d7bda898ea27db304)), closes [#1195](https://github.com/siteboon/claudecodeui/issues/1195)
* **providers:** accept custom model ids that contain spaces ([#2027](https://github.com/siteboon/claudecodeui/issues/2027)) ([616daae](https://github.com/siteboon/claudecodeui/commit/616daaea59df467ddb986fff953827c41262a2ed)), closes [#1832](https://github.com/siteboon/claudecodeui/issues/1832)
* **workspace:** lower the shell when the mobile keyboard hides unreported ([#2008](https://github.com/siteboon/claudecodeui/issues/2008)) ([98dd04a](https://github.com/siteboon/claudecodeui/commit/98dd04a020a5c8ea83cec8a12f0aa1d621161ac4)), closes [#1456](https://github.com/siteboon/claudecodeui/issues/1456)

### Tests

* **chat:** pass the per-session stream refs in the clock skew test ([#2023](https://github.com/siteboon/claudecodeui/issues/2023)) ([5c1d9db](https://github.com/siteboon/claudecodeui/commit/5c1d9dbbbd71ffdd1341a4c8d19f75ed358a7f33)), closes [#2009](https://github.com/siteboon/claudecodeui/issues/2009) [#2010](https://github.com/siteboon/claudecodeui/issues/2010) [#2009](https://github.com/siteboon/claudecodeui/issues/2009) [#2010](https://github.com/siteboon/claudecodeui/issues/2010)

## [1.37.13](https://github.com/siteboon/claudecodeui/compare/v1.37.12...v1.37.13) (2026-12-10)

### New Features

* **chat:** quote part of a reply into the composer or a new session ([#1966](https://github.com/siteboon/claudecodeui/issues/1966)) ([438cdbe](https://github.com/siteboon/claudecodeui/commit/438cdbe6f30e29e7c877f4b5a97a09882f975d77))
* **i18n:** complete Japanese translation and add Japanese git namespace ([#1943](https://github.com/siteboon/claudecodeui/issues/1943)) ([29736fb](https://github.com/siteboon/claudecodeui/commit/29736fbb2002655a1cfc6a367a962e87ce3ac28f)), closes [#1768](https://github.com/siteboon/claudecodeui/issues/1768)
* **opencode:** add MiniMax M4 to the OpenCode Go catalog ([#1933](https://github.com/siteboon/claudecodeui/issues/1933)) ([c975dbd](https://github.com/siteboon/claudecodeui/commit/c975dbd57731179caac8cc0862862328cca7ce50))
* **providers:** list Amazon Bedrock's models in the Claude and Codex pickers ([#1930](https://github.com/siteboon/claudecodeui/issues/1930)) ([92add90](https://github.com/siteboon/claudecodeui/commit/92add9091948d9b1b91f7d6b781f83673ef20714))

### Bug Fixes

* **chat:** display text from wrapped MCP results ([#1938](https://github.com/siteboon/claudecodeui/issues/1938)) ([34348f9](https://github.com/siteboon/claudecodeui/commit/34348f94e44d7701a8fae6654a6db9df51f8e09b))
* **chat:** move a Claude session to its new transcript after a first-prompt edit ([#1956](https://github.com/siteboon/claudecodeui/issues/1956)) ([3371f03](https://github.com/siteboon/claudecodeui/commit/3371f0307976412dc3e6f7430499554b2aa30091))
* **chat:** show AskUserQuestion answers as they arrive ([#1947](https://github.com/siteboon/claudecodeui/issues/1947)) ([724671c](https://github.com/siteboon/claudecodeui/commit/724671cb22c7b310a6b13e88ea23915a5144555a))
* **version:** ignore pre-release suffixes when checking for updates ([#1927](https://github.com/siteboon/claudecodeui/issues/1927)) ([0872dda](https://github.com/siteboon/claudecodeui/commit/0872dda7c20bb1b0f77f2a88a400d572e2149095))

## [1.37.12](https://github.com/siteboon/claudecodeui/compare/v1.37.11...v1.37.12) (2026-12-07)

### New Features

* **notifications:** say the project and session name after the sound ([#1892](https://github.com/siteboon/claudecodeui/issues/1892)) ([e2f59c2](https://github.com/siteboon/claudecodeui/commit/e2f59c293672c894c835c4ec0d01070a2a0983c3)), closes [#1891](https://github.com/siteboon/claudecodeui/issues/1891)
* **opencode:** add MiniMax M3.1 Flash to the OpenCode Go catalog ([#1883](https://github.com/siteboon/claudecodeui/issues/1883)) ([f000b29](https://github.com/siteboon/claudecodeui/commit/f000b29932ba039d01acf824f2a94bd2bea2420f))
* **plugins:** let plugin UIs archive or delete projects and sessions ([#1880](https://github.com/siteboon/claudecodeui/issues/1880)) ([64d2c97](https://github.com/siteboon/claudecodeui/commit/64d2c973ebef9f7061b2d9ff6ab96f04e6f02ac6))
* **shell:** keep a detached PTY alive while it is producing output ([#1912](https://github.com/siteboon/claudecodeui/issues/1912)) ([a96c00a](https://github.com/siteboon/claudecodeui/commit/a96c00a165ebc91e4da36ff8781c0db3fc95c91d)), closes [#1904](https://github.com/siteboon/claudecodeui/issues/1904)
* **sidebar:** collapse projects in the archive ([#1909](https://github.com/siteboon/claudecodeui/issues/1909)) ([5a789ef](https://github.com/siteboon/claudecodeui/commit/5a789ef47de2b4691531ca143cbc09345b8af08b))

### Bug Fixes

* **chat:** refuse to send while the routed session is unresolved ([#1932](https://github.com/siteboon/claudecodeui/issues/1932)) ([747a8e2](https://github.com/siteboon/claudecodeui/commit/747a8e2fd219ca9c0baa576e710577f2056dabd2)), closes [#1847](https://github.com/siteboon/claudecodeui/issues/1847)
* **chat:** stop the transcript jumping while scrolling up ([#1931](https://github.com/siteboon/claudecodeui/issues/1931)) ([21fe7cd](https://github.com/siteboon/claudecodeui/commit/21fe7cdfdb64cb20c6693c39659d60d8ef2c721e))
* **i18n:** fill Korean translation gaps and localize plugin labels ([#1903](https://github.com/siteboon/claudecodeui/issues/1903)) ([7f8c8fc](https://github.com/siteboon/claudecodeui/commit/7f8c8fc4beca442ce08a0fb05fff4f39a871b496))
* **sidebar:** keep project session row heights stable ([#1900](https://github.com/siteboon/claudecodeui/issues/1900)) ([06a6fe7](https://github.com/siteboon/claudecodeui/commit/06a6fe73c092272f13e116f05103829456697964))

### Documentation

* **plugins:** list the Bedrock Usage plugin ([#1910](https://github.com/siteboon/claudecodeui/issues/1910)) ([f66351f](https://github.com/siteboon/claudecodeui/commit/f66351fa10360921234dac2efa6605602cd54a6d)), closes [#1907](https://github.com/siteboon/claudecodeui/issues/1907)
* **plugins:** list the CoAgent plugin ([#1885](https://github.com/siteboon/claudecodeui/issues/1885)) ([0aa1a35](https://github.com/siteboon/claudecodeui/commit/0aa1a35f2216939eeb40b8117626c6bee0e77b9b)), closes [#1862](https://github.com/siteboon/claudecodeui/issues/1862) [#1863](https://github.com/siteboon/claudecodeui/issues/1863)

## [1.37.11](https://github.com/siteboon/claudecodeui/compare/v1.37.10...v1.37.11) (2026-11-27)

### New Features

* **agent-api:** permission mode per run, capabilities and session status ([#1863](https://github.com/siteboon/claudecodeui/issues/1863)) ([06eb312](https://github.com/siteboon/claudecodeui/commit/06eb312a371b7da839aa08b4182e87c4ba414ffe))
* **chat:** remember the permission mode per session and start new chats from the project's last selection ([#1850](https://github.com/siteboon/claudecodeui/issues/1850)) ([1e9558d](https://github.com/siteboon/claudecodeui/commit/1e9558dc0dd29f1f9f4d10fc9fbf92a420507210)), closes [#1740](https://github.com/siteboon/claudecodeui/issues/1740)
* **plugins:** let plugins render the chat rows of their tools ([#1862](https://github.com/siteboon/claudecodeui/issues/1862)) ([8026251](https://github.com/siteboon/claudecodeui/commit/802625193deb419055eba6a7bd54deb0cfd677c6))
* **sidebar:** pin sessions from conversation search results ([#1865](https://github.com/siteboon/claudecodeui/issues/1865)) ([12af41e](https://github.com/siteboon/claudecodeui/commit/12af41eb90094346f20f0a21dc7f1dcd6cadecdd))

### Bug Fixes

* **chat:** restore full-width composer on narrow panes and align activity tabs ([#1876](https://github.com/siteboon/claudecodeui/issues/1876)) ([a2b8d44](https://github.com/siteboon/claudecodeui/commit/a2b8d4489cc2be4e27e3ceb176f9649a9db2c8b5)), closes [#1830](https://github.com/siteboon/claudecodeui/issues/1830) [pre-#1830](https://github.com/siteboon/pre-/issues/1830)

## [1.37.10](https://github.com/siteboon/claudecodeui/compare/v1.37.9...v1.37.10) (2026-11-25)

### New Features

* **chat:** scale transcript and composer width with the pane ([#1830](https://github.com/siteboon/claudecodeui/issues/1830)) ([b1d5fb2](https://github.com/siteboon/claudecodeui/commit/b1d5fb298dcc1426a048b7d0e7ab1593ae57fe0a))
* **codex:** update the Codex CLI from Settings without rebuilding CloudCLI ([#1802](https://github.com/siteboon/claudecodeui/issues/1802)) ([4dcbb71](https://github.com/siteboon/claudecodeui/commit/4dcbb7145fc4afd5119ca7cfff9d9ff1ec59fba7))
* **sidebar:** pin sessions while preserving fork trees ([#1812](https://github.com/siteboon/claudecodeui/issues/1812)) ([53dea39](https://github.com/siteboon/claudecodeui/commit/53dea39fab9e98d23252276c09b32e328f4f558d))

### Bug Fixes

* **assets:** report and correlate attachment upload failures ([#1814](https://github.com/siteboon/claudecodeui/issues/1814)) ([16defeb](https://github.com/siteboon/claudecodeui/commit/16defeb6d83841dbef5c4f19972eabafc8605a11))
* **auth:** compare API_KEY and Browser MCP token in constant time ([#1804](https://github.com/siteboon/claudecodeui/issues/1804)) ([b695914](https://github.com/siteboon/claudecodeui/commit/b6959148ec006f258d737e72bb630ff2e5e84672))
* **chat:** improve markdown table column sizing and line breaks ([#1825](https://github.com/siteboon/claudecodeui/issues/1825)) ([d0604e2](https://github.com/siteboon/claudecodeui/commit/d0604e2cc350cc345dd6a6b8d14223ff119b5555))
* **chat:** name attachments refused for size or count instead of dropping them ([#1801](https://github.com/siteboon/claudecodeui/issues/1801)) ([d17b8a9](https://github.com/siteboon/claudecodeui/commit/d17b8a97d2ba66daa6a97e21b464f3cf5aab2506))
* **editor:** stop the docked editor from snapping width when the resize handle is pressed ([#1799](https://github.com/siteboon/claudecodeui/issues/1799)) ([3aa4645](https://github.com/siteboon/claudecodeui/commit/3aa464521a3881d454dc2a34354d6904fcc51116))
* keep optional web fonts from blocking startup ([#1815](https://github.com/siteboon/claudecodeui/issues/1815)) ([09ff15b](https://github.com/siteboon/claudecodeui/commit/09ff15bd6680edb6f230cee9d8e27041d5a577dd))
* **models:** keep a provider-reported session model that equals the built-in default ([#1813](https://github.com/siteboon/claudecodeui/issues/1813)) ([43e57ec](https://github.com/siteboon/claudecodeui/commit/43e57ecf2f712ff533e5b3f51536fb675d8861f1))
* **server:** parse request bodies only after authentication ([#1805](https://github.com/siteboon/claudecodeui/issues/1805)) ([d3d8741](https://github.com/siteboon/claudecodeui/commit/d3d87414d64c6367ed0c85f5a6015e9a12793475))

## [1.37.9](https://github.com/siteboon/claudecodeui/compare/v1.37.8...v1.37.9) (2026-11-16)

### New Features

* **claude:** offer pinned model versions in the Claude model picker ([#1790](https://github.com/siteboon/claudecodeui/issues/1790)) ([5bf1e91](https://github.com/siteboon/claudecodeui/commit/5bf1e91da160cffdd0767b5cbe6c17da4d9395b1))
* **desktop:** add Linux .deb build ([#1092](https://github.com/siteboon/claudecodeui/issues/1092)) ([a8c7813](https://github.com/siteboon/claudecodeui/commit/a8c781397e38bde5f9020d4605bcfc382350c4e1)), closes [#1066](https://github.com/siteboon/claudecodeui/issues/1066)
* **i18n:** complete Turkish translation and add Turkish git namespace ([#1768](https://github.com/siteboon/claudecodeui/issues/1768)) ([62cfa8e](https://github.com/siteboon/claudecodeui/commit/62cfa8e526051ceff52a3b50d755b3598d2364fc))
* **sidebar:** load older conversations on scroll ([#1784](https://github.com/siteboon/claudecodeui/issues/1784)) ([d18035f](https://github.com/siteboon/claudecodeui/commit/d18035f4c1087d0e5de930a58ea06ac19b0353eb)), closes [#1735](https://github.com/siteboon/claudecodeui/issues/1735)
* **sidebar:** show forked sessions as a tree in Projects ([#1621](https://github.com/siteboon/claudecodeui/issues/1621)) ([9497bcb](https://github.com/siteboon/claudecodeui/commit/9497bcb94a25ad44b379ec2f9fd9f5da36b7059e))

### Bug Fixes

* **agent:** let an API caller run Claude attended for MCP forms ([#1766](https://github.com/siteboon/claudecodeui/issues/1766)) ([8b46503](https://github.com/siteboon/claudecodeui/commit/8b46503e9a1e4c6aaa3e0d90110dc540ac8b5af5))
* **chat:** clean up only the chat a send came from ([#1775](https://github.com/siteboon/claudecodeui/issues/1775)) ([44fb09e](https://github.com/siteboon/claudecodeui/commit/44fb09e6646b20a934924219861f8b9e96d75309)), closes [#1774](https://github.com/siteboon/claudecodeui/issues/1774)
* **chat:** dispatch a queued message as soon as the run it waited on settles ([#1697](https://github.com/siteboon/claudecodeui/issues/1697)) ([affe25d](https://github.com/siteboon/claudecodeui/commit/affe25d7a455052460e9c6bb9d9a6759847bb990)), closes [#1331](https://github.com/siteboon/claudecodeui/issues/1331) [#1331](https://github.com/siteboon/claudecodeui/issues/1331) [#1338](https://github.com/siteboon/claudecodeui/issues/1338) [#1763](https://github.com/siteboon/claudecodeui/issues/1763)
* **chat:** keep token usage visible while the agent asks a question ([#1785](https://github.com/siteboon/claudecodeui/issues/1785)) ([a3a1d3a](https://github.com/siteboon/claudecodeui/commit/a3a1d3ab0f210649607c2291fd59a4a4ed1c5164))
* **chat:** report a background task stop that does not take ([#1762](https://github.com/siteboon/claudecodeui/issues/1762)) ([4e20c29](https://github.com/siteboon/claudecodeui/commit/4e20c29c313071baef2d973051e8ac272afb6b4a))
* **chat:** stop Escape in a rename or menu from aborting the running turn ([#1791](https://github.com/siteboon/claudecodeui/issues/1791)) ([e3980d6](https://github.com/siteboon/claudecodeui/commit/e3980d60082c047292497ace1aceec3905f8389c))
* clarify Fable naming convention ([0d94dcc](https://github.com/siteboon/claudecodeui/commit/0d94dcc616acbb6b307dec11d8245d9b785bcb78))
* **opencode:** read v2 `providers` config and JSONC for status and models ([#1783](https://github.com/siteboon/claudecodeui/issues/1783)) ([66c507a](https://github.com/siteboon/claudecodeui/commit/66c507ae4eae1ac2c151a0581fcd022caebd270f)), closes [#1771](https://github.com/siteboon/claudecodeui/issues/1771)
* **scheduled-messages:** stop one held-open turn from blocking every queued message ([#1763](https://github.com/siteboon/claudecodeui/issues/1763)) ([a306d01](https://github.com/siteboon/claudecodeui/commit/a306d01cb7ebdad33317e84a8b73142283167dc9))
* **side-questions:** keep reasoning out of answers and break between messages ([#1767](https://github.com/siteboon/claudecodeui/issues/1767)) ([fe5b2e7](https://github.com/siteboon/claudecodeui/commit/fe5b2e71fce6e79b18f451f9bee026019bc719aa))

## [1.37.8](https://github.com/siteboon/claudecodeui/compare/v1.37.7...v1.37.8) (2026-11-07)

### New Features

* **browser-use:** add browser_upload_file MCP tool ([#1704](https://github.com/siteboon/claudecodeui/issues/1704)) ([2c49a4a](https://github.com/siteboon/claudecodeui/commit/2c49a4a178b47bf90a27f405fb7692d9c528b70b))
* **chat:** side questions answered by each provider's own session ([#1673](https://github.com/siteboon/claudecodeui/issues/1673)) ([dcc0bfb](https://github.com/siteboon/claudecodeui/commit/dcc0bfbce58142ca41c526d13c83b7e5a9b4cf3e)), closes [#N](https://github.com/siteboon/claudecodeui/issues/N) [#1698](https://github.com/siteboon/claudecodeui/issues/1698)
* **chat:** steer a message into the running Claude turn at its next tool call ([#1760](https://github.com/siteboon/claudecodeui/issues/1760)) ([624da21](https://github.com/siteboon/claudecodeui/commit/624da21b795e90d1bdaa18c947d1868391dbe9fc))
* **code-editor:** download the original file from the binary viewer ([#1759](https://github.com/siteboon/claudecodeui/issues/1759)) ([ca95ec4](https://github.com/siteboon/claudecodeui/commit/ca95ec4ce50bd165d296484206dcf9b450b0add0)), closes [#1692](https://github.com/siteboon/claudecodeui/issues/1692)
* **notifications:** add an opt-in webhook channel for run lifecycle events ([#1714](https://github.com/siteboon/claudecodeui/issues/1714)) ([0b581d4](https://github.com/siteboon/claudecodeui/commit/0b581d4c19566988236699b6f72b2d99efeb0e29)), closes [#1586](https://github.com/siteboon/claudecodeui/issues/1586)
* **sidebar:** separate Archive and Delete in the session menu ([#1758](https://github.com/siteboon/claudecodeui/issues/1758)) ([b994762](https://github.com/siteboon/claudecodeui/commit/b994762e09720bdfdac30d37766864bf69cb9ac2))

### Bug Fixes

* **chat:** decode Unicode file link paths before opening ([#1711](https://github.com/siteboon/claudecodeui/issues/1711)) ([58a28e0](https://github.com/siteboon/claudecodeui/commit/58a28e0445dbf194ada459cb5ccf0edb9f7631af))
* **chat:** show MCP elicitation requests instead of declining them unseen ([#1725](https://github.com/siteboon/claudecodeui/issues/1725)) ([c6d6668](https://github.com/siteboon/claudecodeui/commit/c6d6668d50b01bf12036ebfbb088aac8020b86da))
* **file-tree:** fall back when Copy Path cannot use the Clipboard API ([#1719](https://github.com/siteboon/claudecodeui/issues/1719)) ([1e580f1](https://github.com/siteboon/claudecodeui/commit/1e580f1e9f0431685d916657704985a6f238fd7a)), closes [#1642](https://github.com/siteboon/claudecodeui/issues/1642) [#1642](https://github.com/siteboon/claudecodeui/issues/1642)
* **opencode:** list the user's OpenCode models on slow or busy hosts ([#1724](https://github.com/siteboon/claudecodeui/issues/1724)) ([b28a767](https://github.com/siteboon/claudecodeui/commit/b28a767c1c2426b19b9536db1b2b68e52638a9f2)), closes [#1695](https://github.com/siteboon/claudecodeui/issues/1695)
* **opencode:** read only the requested page of a session's history ([#1722](https://github.com/siteboon/claudecodeui/issues/1722)) ([0bd1b79](https://github.com/siteboon/claudecodeui/commit/0bd1b79b821b891f09e18b3ff4a88f9fda55e5f3)), closes [#1696](https://github.com/siteboon/claudecodeui/issues/1696) [#1696](https://github.com/siteboon/claudecodeui/issues/1696)

### Documentation

* **plugins:** list the ccx plugin ([#1718](https://github.com/siteboon/claudecodeui/issues/1718)) ([7c1a631](https://github.com/siteboon/claudecodeui/commit/7c1a631f94ab321cbf057aca1db1e3f134bfff00)), closes [#1636](https://github.com/siteboon/claudecodeui/issues/1636)

### Maintenance

* **deps:** upgrade Codex CLI and SDK to 0.166.0 ([#1738](https://github.com/siteboon/claudecodeui/issues/1738)) ([7288d19](https://github.com/siteboon/claudecodeui/commit/7288d194e33fd6e4bf07dabe593ceb3ebcebedf3))

## [1.37.7](https://github.com/siteboon/claudecodeui/compare/v1.37.6...v1.37.7) (2026-10-31)

### New Features

* **browser-use:** let the user click and type in the Browser panel ([#1571](https://github.com/siteboon/claudecodeui/issues/1571)) ([a3a51d9](https://github.com/siteboon/claudecodeui/commit/a3a51d906ffb0906428f2fdbd13e2657441e96eb)), closes [#1570](https://github.com/siteboon/claudecodeui/issues/1570)
* **sidebar:** rename sessions by double-clicking their title ([#1693](https://github.com/siteboon/claudecodeui/issues/1693)) ([fc2de9f](https://github.com/siteboon/claudecodeui/commit/fc2de9ff5742865f0fc51d2dcebb44057120f58a))

### Bug Fixes

* **chat:** keep Enter a newline on on-screen keyboards ([#1602](https://github.com/siteboon/claudecodeui/issues/1602)) ([a11e469](https://github.com/siteboon/claudecodeui/commit/a11e469a56e143865de868ad46a1ce30152e7c14))
* **chat:** keep the composer buttons on one row as the token count grows ([#1683](https://github.com/siteboon/claudecodeui/issues/1683)) ([383e4f1](https://github.com/siteboon/claudecodeui/commit/383e4f1a67dd41e25a434770278d7707622cf8b4))
* **claude:** label SDK sessions as claudecodeui ([#1677](https://github.com/siteboon/claudecodeui/issues/1677)) ([154b3b1](https://github.com/siteboon/claudecodeui/commit/154b3b14d350a372dc085a62fa70f7e5e1810305))
* **sidebar:** offer session forking in the mobile options sheet ([#1597](https://github.com/siteboon/claudecodeui/issues/1597)) ([3491cf9](https://github.com/siteboon/claudecodeui/commit/3491cf9fa4262cf85bfffca4829d565ff959bcdf))

## [1.37.6](https://github.com/siteboon/claudecodeui/compare/v1.37.5...v1.37.6) (2026-10-27)

### New Features

* **chat:** name the permission mode in the composer ([#1631](https://github.com/siteboon/claudecodeui/issues/1631)) ([a82918c](https://github.com/siteboon/claudecodeui/commit/a82918cac9cde8bee79173b193002efdbe1f7a30)), closes [#1593](https://github.com/siteboon/claudecodeui/issues/1593)
* **i18n:** add Simplified and Traditional Chinese Git namespace ([#1653](https://github.com/siteboon/claudecodeui/issues/1653)) ([ba51f62](https://github.com/siteboon/claudecodeui/commit/ba51f627813fcf79c11ce9ec76782401d76f5b20))
* **i18n:** complete Spanish translations ([#1624](https://github.com/siteboon/claudecodeui/issues/1624)) ([7238368](https://github.com/siteboon/claudecodeui/commit/7238368fca24e90938e9a6736d38af8b86575eb9))
* **providers:** show installed CLI versions and update a CLI from Settings ([#1609](https://github.com/siteboon/claudecodeui/issues/1609)) ([bfb5319](https://github.com/siteboon/claudecodeui/commit/bfb531973a00fb3b1b77db18d9fa07de36390811)), closes [#1529](https://github.com/siteboon/claudecodeui/issues/1529)
* **sidebar:** optionally remember expanded projects ([#1648](https://github.com/siteboon/claudecodeui/issues/1648)) ([97560f1](https://github.com/siteboon/claudecodeui/commit/97560f12e4d2e62f9bb0bdbdc2884c7d960deecf))

### Bug Fixes

* **chat:** clear a background task chip whose task already ended ([#1657](https://github.com/siteboon/claudecodeui/issues/1657)) ([3fe5aaa](https://github.com/siteboon/claudecodeui/commit/3fe5aaa3e634da080cd3ffde670529b1f4ae7578)), closes [#1656](https://github.com/siteboon/claudecodeui/issues/1656)
* **chat:** keep every follow-up queued while a turn runs ([#1634](https://github.com/siteboon/claudecodeui/issues/1634)) ([527d2ea](https://github.com/siteboon/claudecodeui/commit/527d2ea8239b340ea396f90ad8e858f0eaed14f8)), closes [#1587](https://github.com/siteboon/claudecodeui/issues/1587) [#1587](https://github.com/siteboon/claudecodeui/issues/1587)
* **claude:** keep the Artifact tools in SDK-driven sessions ([#1647](https://github.com/siteboon/claudecodeui/issues/1647)) ([09e6106](https://github.com/siteboon/claudecodeui/commit/09e61067be9338efc7fc0b23f358414d3e47ca50))
* **claude:** type buildClaudeSdkEnv so the server build passes ([#1674](https://github.com/siteboon/claudecodeui/issues/1674)) ([cbdf8a4](https://github.com/siteboon/claudecodeui/commit/cbdf8a417527f2a73a687d133854bf7ec3c83180))
* **file-tree:** let the viewer read any file under the workspace root ([#1622](https://github.com/siteboon/claudecodeui/issues/1622)) ([80fbeac](https://github.com/siteboon/claudecodeui/commit/80fbeac124f917a9e67787777eb95a463582e62d))
* **scheduled-messages:** take a sent message's banner down without a reload ([#1613](https://github.com/siteboon/claudecodeui/issues/1613)) ([4edd7e9](https://github.com/siteboon/claudecodeui/commit/4edd7e940fa90d52fb3588aea269511f6d64ca2d)), closes [#1546](https://github.com/siteboon/claudecodeui/issues/1546) [#1546](https://github.com/siteboon/claudecodeui/issues/1546)
* **sessions:** make the session watcher's ignore list take effect again ([#1638](https://github.com/siteboon/claudecodeui/issues/1638)) ([e66cafc](https://github.com/siteboon/claudecodeui/commit/e66cafcb6129297060e612bcfccf867343828045)), closes [#1156](https://github.com/siteboon/claudecodeui/issues/1156)
* **sessions:** skip malformed JSONL lines instead of dropping the rest of the file ([#1643](https://github.com/siteboon/claudecodeui/issues/1643)) ([6780c08](https://github.com/siteboon/claudecodeui/commit/6780c0845c924f664243782ffd703f5e4097a690))
* **sidebar:** make "Load more sessions" fetch every time it is clicked ([#1629](https://github.com/siteboon/claudecodeui/issues/1629)) ([8d9bfbc](https://github.com/siteboon/claudecodeui/commit/8d9bfbcd0923019b53eedadf94567e3d79e21b9e)), closes [#1598](https://github.com/siteboon/claudecodeui/issues/1598) [#1598](https://github.com/siteboon/claudecodeui/issues/1598)

### Refactoring

* **claude:** migrate the runtime provider to TypeScript ([#1600](https://github.com/siteboon/claudecodeui/issues/1600)) ([7ccd6ab](https://github.com/siteboon/claudecodeui/commit/7ccd6ab9a1829f7e82e55a1e2a49bc0c4bf5dc2f))

## [1.37.5](https://github.com/siteboon/claudecodeui/compare/v1.37.4...v1.37.5) (2026-10-17)

### New Features

* **chat:** offer to queue a message behind a session's background work ([#1583](https://github.com/siteboon/claudecodeui/issues/1583)) ([82a2b62](https://github.com/siteboon/claudecodeui/commit/82a2b62a5e6085a41acb3ac908fa21e493ba43fd))
* **opencode:** show task calls as subagents ([#1443](https://github.com/siteboon/claudecodeui/issues/1443)) ([02e44b0](https://github.com/siteboon/claudecodeui/commit/02e44b016d43aadf3513ff2795e536df3817f4b4))
* **providers:** let a provider list only its custom models ([#1561](https://github.com/siteboon/claudecodeui/issues/1561)) ([abc14eb](https://github.com/siteboon/claudecodeui/commit/abc14eb27cc4b60b08535983953a9f6912205969)), closes [#1513](https://github.com/siteboon/claudecodeui/issues/1513)

### Bug Fixes

* **auth:** ignore auth headers replayed by cached responses ([#1549](https://github.com/siteboon/claudecodeui/issues/1549)) ([b26207a](https://github.com/siteboon/claudecodeui/commit/b26207ac5edd10c7558cf9894d151810b998257a))
* **claude:** measure the context window against the SDK-reported window ([#1557](https://github.com/siteboon/claudecodeui/issues/1557)) ([5d76a2d](https://github.com/siteboon/claudecodeui/commit/5d76a2d85d957912e7e9c83a25731d86d48162a5)), closes [#1505](https://github.com/siteboon/claudecodeui/issues/1505)
* **codex:** read inherited history in reference-backed forks ([#1530](https://github.com/siteboon/claudecodeui/issues/1530)) ([92ccebc](https://github.com/siteboon/claudecodeui/commit/92ccebc660749e63ba8f2b51fac3e3ba2c8b7462))
* **commands:** keep multi-line slash command arguments in $ARGUMENTS ([#1581](https://github.com/siteboon/claudecodeui/issues/1581)) ([d1a4929](https://github.com/siteboon/claudecodeui/commit/d1a49297dd3884c5c4299694d379e76be11be25f)), closes [#1523](https://github.com/siteboon/claudecodeui/issues/1523) [#1523](https://github.com/siteboon/claudecodeui/issues/1523) [#1523](https://github.com/siteboon/claudecodeui/issues/1523)
* **opencode:** discover models for connected providers ([#1578](https://github.com/siteboon/claudecodeui/issues/1578)) ([6c50659](https://github.com/siteboon/claudecodeui/commit/6c506597d677988bcddf9b79bee982ef05d9cad9))
* **plugins:** explain why a plugin git clone or pull failed ([#1562](https://github.com/siteboon/claudecodeui/issues/1562)) ([94da1c2](https://github.com/siteboon/claudecodeui/commit/94da1c221f15a377e9624753d8009ca35c3c06f7)), closes [#1511](https://github.com/siteboon/claudecodeui/issues/1511) [#1511](https://github.com/siteboon/claudecodeui/issues/1511)
* **sessions:** show pasted text instead of raw <pasted_content> tags ([#1504](https://github.com/siteboon/claudecodeui/issues/1504)) ([0753fc6](https://github.com/siteboon/claudecodeui/commit/0753fc6b3b9d46b243fdf5e8ada8a0a8932b3f7f))
* **sessions:** stop showing logged API requests as repeated messages ([#1596](https://github.com/siteboon/claudecodeui/issues/1596)) ([16311b6](https://github.com/siteboon/claudecodeui/commit/16311b635197bf8cff6a5ed7ceeeb9fba3a9960b))

### Documentation

* **plugins:** drop the Claude Watch plugin whose repository is gone ([#1577](https://github.com/siteboon/claudecodeui/issues/1577)) ([cfd2cc0](https://github.com/siteboon/claudecodeui/commit/cfd2cc0218cc44a2c6be741e5582b0242215df30)), closes [#1510](https://github.com/siteboon/claudecodeui/issues/1510)

## [1.37.4](https://github.com/siteboon/claudecodeui/compare/v1.37.3...v1.37.4) (2026-10-09)

### New Features

* **1188:** let the sidebar be resized ([#1189](https://github.com/siteboon/claudecodeui/issues/1189)) ([6c51fca](https://github.com/siteboon/claudecodeui/commit/6c51fcaa76c250af70561fad7312c5a7f841a733))
* **chat:** label each assistant reply with the model that answered it ([#1391](https://github.com/siteboon/claudecodeui/issues/1391)) ([7f4eba7](https://github.com/siteboon/claudecodeui/commit/7f4eba78c4dc887df9ca2c640e4ac6555996a426)), closes [#1059](https://github.com/siteboon/claudecodeui/issues/1059)
* **chat:** render workspace image paths in markdown ([#1307](https://github.com/siteboon/claudecodeui/issues/1307)) ([4b98d2e](https://github.com/siteboon/claudecodeui/commit/4b98d2eaec077470b737790b32e896051c5ff5ba))
* **chat:** say a compaction out loud, as one row with its summary folded in ([#1295](https://github.com/siteboon/claudecodeui/issues/1295)) ([d450ed8](https://github.com/siteboon/claudecodeui/commit/d450ed8521e71d731265021c75980656ab20c185)), closes [#1292](https://github.com/siteboon/claudecodeui/issues/1292)
* **codex:** add GPT-6 Sol and GPT-6 Luna models ([#1435](https://github.com/siteboon/claudecodeui/issues/1435)) ([48c8ae4](https://github.com/siteboon/claudecodeui/commit/48c8ae4c55075325c2f5ca81664db7b21d23f432)), closes [#1415](https://github.com/siteboon/claudecodeui/issues/1415)
* **git:** compare the working copy against any branch in Source Control ([#1369](https://github.com/siteboon/claudecodeui/issues/1369)) ([a2ed7f3](https://github.com/siteboon/claudecodeui/commit/a2ed7f3c85b04da01c8376e7a295e7740e4fe00b)), closes [#298](https://github.com/siteboon/claudecodeui/issues/298)
* **i18n:** add Brazilian Portuguese language support ([#1518](https://github.com/siteboon/claudecodeui/issues/1518)) ([6b2fdd8](https://github.com/siteboon/claudecodeui/commit/6b2fdd8ebd00474485bf3473135439a7772c9ca9))
* **i18n:** add Czech language support ([#1384](https://github.com/siteboon/claudecodeui/issues/1384)) ([7fb91f0](https://github.com/siteboon/claudecodeui/commit/7fb91f000ffc082f9eb73d5e49b80d80d830742c)), closes [#1328](https://github.com/siteboon/claudecodeui/issues/1328)
* **i18n:** add Hebrew language support ([#1509](https://github.com/siteboon/claudecodeui/issues/1509)) ([6f579b5](https://github.com/siteboon/claudecodeui/commit/6f579b5c77a8baa1af6a740a9fc1fe720a9f4b86))
* **i18n:** add Indonesian language support ([#1328](https://github.com/siteboon/claudecodeui/issues/1328)) ([b8e572b](https://github.com/siteboon/claudecodeui/commit/b8e572bdf919752aa17b521a2784341b7665beca))
* **plugins:** recommend Agent Monitor plugin ([#1474](https://github.com/siteboon/claudecodeui/issues/1474)) ([dc94683](https://github.com/siteboon/claudecodeui/commit/dc9468300404aefd88734157f574f9d751f37d64))
* **plugins:** recommend GLM Usage plugin ([#1323](https://github.com/siteboon/claudecodeui/issues/1323)) ([f05ba1f](https://github.com/siteboon/claudecodeui/commit/f05ba1fd6c6fc8cd0da180cee079fec66531a9bf))
* **providers:** let custom models declare reasoning-effort levels ([#1418](https://github.com/siteboon/claudecodeui/issues/1418)) ([51fb575](https://github.com/siteboon/claudecodeui/commit/51fb575793f7f5f66131282e0a3eb46062fd79ef)), closes [#1294](https://github.com/siteboon/claudecodeui/issues/1294)
* **quick-settings:** add Settings/Commands tabs and pin-to-dock to the right panel ([#1371](https://github.com/siteboon/claudecodeui/issues/1371)) ([9212ee3](https://github.com/siteboon/claudecodeui/commit/9212ee33618ad0daee9f3556b85c80f811637ffb)), closes [#508](https://github.com/siteboon/claudecodeui/issues/508)
* **sessions:** report turns driven by the Claude CLI as running ([#1394](https://github.com/siteboon/claudecodeui/issues/1394)) ([3cc73ed](https://github.com/siteboon/claudecodeui/commit/3cc73ede4cef51927de79d39b6e820e58cda050c))
* **settings:** close settings modal with escape and backdrop click ([#1164](https://github.com/siteboon/claudecodeui/issues/1164)) ([3ed3be5](https://github.com/siteboon/claudecodeui/commit/3ed3be5aa047b17ed1f6e591cfd3692eda2f1160))
* **settings:** let the theme follow the operating system appearance ([#1393](https://github.com/siteboon/claudecodeui/issues/1393)) ([87c44f5](https://github.com/siteboon/claudecodeui/commit/87c44f58edb1f091e9e060d159838df7e7b5626c))
* **settings:** show the permission rules from Claude's settings files (read-only) ([#1492](https://github.com/siteboon/claudecodeui/issues/1492)) ([4567700](https://github.com/siteboon/claudecodeui/commit/4567700825e3c1fa99010bdd95b5f5c42272c7de)), closes [#109](https://github.com/siteboon/claudecodeui/issues/109)
* **sidebar:** pin expanded project header while sessions scroll ([#1312](https://github.com/siteboon/claudecodeui/issues/1312)) ([b028e0d](https://github.com/siteboon/claudecodeui/commit/b028e0d886c059e6c4c21137e8dbe05068c8877f))
* **sidebar:** select and delete several of a project's sessions at once ([#1404](https://github.com/siteboon/claudecodeui/issues/1404)) ([f34ac83](https://github.com/siteboon/claudecodeui/commit/f34ac8342e953aeb457b11431912c8d8301e4154)), closes [#814](https://github.com/siteboon/claudecodeui/issues/814)
* **workspace:** rename a session by double-clicking its title in the chat header ([#1374](https://github.com/siteboon/claudecodeui/issues/1374)) ([09892b5](https://github.com/siteboon/claudecodeui/commit/09892b575bd1c85caf041fb86aa2b846df797c9b)), closes [#512](https://github.com/siteboon/claudecodeui/issues/512) [#512](https://github.com/siteboon/claudecodeui/issues/512)

### Bug Fixes

* **auth:** render the message of a structured error envelope ([#1425](https://github.com/siteboon/claudecodeui/issues/1425)) ([f24fa19](https://github.com/siteboon/claudecodeui/commit/f24fa191504fc0bade5e2607b79249738aa198e5)), closes [#1300](https://github.com/siteboon/claudecodeui/issues/1300)
* **auth:** stop token refreshes and language changes from remounting the app ([#1408](https://github.com/siteboon/claudecodeui/issues/1408)) ([dc7cb6c](https://github.com/siteboon/claudecodeui/commit/dc7cb6c6dcd22988f3241e10303298046ead351e)), closes [#1269](https://github.com/siteboon/claudecodeui/issues/1269)
* **chat:** Enter that confirms an IME candidate must not send on Safari ([#1332](https://github.com/siteboon/claudecodeui/issues/1332)) ([fd424f3](https://github.com/siteboon/claudecodeui/commit/fd424f3fcd739371daeb6b173167e61f95270670))
* **chat:** keep a queued message waiting while background work runs ([#1434](https://github.com/siteboon/claudecodeui/issues/1434)) ([80dd5c2](https://github.com/siteboon/claudecodeui/commit/80dd5c299e6f33c1a8b52761c00d418e6bfadfe7)), closes [#1334](https://github.com/siteboon/claudecodeui/issues/1334)
* **chat:** make in-chat file references land where they point ([#1256](https://github.com/siteboon/claudecodeui/issues/1256)) ([580be52](https://github.com/siteboon/claudecodeui/commit/580be52dacd3538f1b0ec6fee56aa02d793cd21a))
* **chat:** refetch the @ file list each time the dropdown opens ([#1411](https://github.com/siteboon/claudecodeui/issues/1411)) ([fce5c2e](https://github.com/siteboon/claudecodeui/commit/fce5c2e73f9d29d0afca5a490dfaf827f9bdbba7)), closes [#1367](https://github.com/siteboon/claudecodeui/issues/1367) [#1367](https://github.com/siteboon/claudecodeui/issues/1367)
* **chat:** render LaTeX \(…\) and \[…\] math in assistant messages ([#1385](https://github.com/siteboon/claudecodeui/issues/1385)) ([de0908b](https://github.com/siteboon/claudecodeui/commit/de0908b079cfe9bf07a0247211dcf144cc850e4c)), closes [#1123](https://github.com/siteboon/claudecodeui/issues/1123)
* **chat:** send a new chat's first message to one session only ([#1420](https://github.com/siteboon/claudecodeui/issues/1420)) ([bb81d0b](https://github.com/siteboon/claudecodeui/commit/bb81d0b039b9e13fca49cda4f495c6736f79779f)), closes [#1306](https://github.com/siteboon/claudecodeui/issues/1306)
* **chat:** show what a Bash command changed under its command row ([#1483](https://github.com/siteboon/claudecodeui/issues/1483)) ([d392d9e](https://github.com/siteboon/claudecodeui/commit/d392d9eba24f82f60a3e08946ed036d65a263e3c)), closes [#1455](https://github.com/siteboon/claudecodeui/issues/1455) [#1455](https://github.com/siteboon/claudecodeui/issues/1455)
* **chat:** show when the chat connection is lost ([#1485](https://github.com/siteboon/claudecodeui/issues/1485)) ([d4dd34d](https://github.com/siteboon/claudecodeui/commit/d4dd34da1fcab568afefc257e40c14771f076322)), closes [#582](https://github.com/siteboon/claudecodeui/issues/582)
* **chat:** stop lazy transcript rows flickering at the band edge ([#1421](https://github.com/siteboon/claudecodeui/issues/1421)) ([6c8e8be](https://github.com/siteboon/claudecodeui/commit/6c8e8be7f0e9610f47c5a341107d111204ead02e)), closes [#1357](https://github.com/siteboon/claudecodeui/issues/1357)
* **chat:** Tab completes a slash command instead of running it ([#1380](https://github.com/siteboon/claudecodeui/issues/1380)) ([eef9791](https://github.com/siteboon/claudecodeui/commit/eef9791ea34d69c8f88121f52162755fcbe78ee5))
* **claude:** hold the CLI open for backgrounded agents and workflows ([#1291](https://github.com/siteboon/claudecodeui/issues/1291)) ([208c715](https://github.com/siteboon/claudecodeui/commit/208c71560278f7f9607847c0595803a683de2864)), closes [#1113](https://github.com/siteboon/claudecodeui/issues/1113) [#1268](https://github.com/siteboon/claudecodeui/issues/1268)
* **claude:** show session titles instead of prompts in the sidebar ([#1258](https://github.com/siteboon/claudecodeui/issues/1258)) ([7704a90](https://github.com/siteboon/claudecodeui/commit/7704a90523ec6fb9514b2d251db1b18046517f2e))
* **claude:** stop a held run's background tasks before a new turn takes over ([#1395](https://github.com/siteboon/claudecodeui/issues/1395)) ([b9d3d12](https://github.com/siteboon/claudecodeui/commit/b9d3d1299ae946c11e75d06db7409e9e4d402e49)), closes [#884](https://github.com/siteboon/claudecodeui/issues/884)
* **code-editor:** confirm before discarding unsaved changes ([#1409](https://github.com/siteboon/claudecodeui/issues/1409)) ([05b6306](https://github.com/siteboon/claudecodeui/commit/05b6306015bcaa1fd7f583b00a458f78082d1655)), closes [#870](https://github.com/siteboon/claudecodeui/issues/870)
* **codex:** restore user prompts from canonical typed rollout rows ([#1277](https://github.com/siteboon/claudecodeui/issues/1277)) ([5ce8ed4](https://github.com/siteboon/claudecodeui/commit/5ce8ed4537eb71397885a8a180e1d5090aa3bc2d))
* **codex:** support image-only prompts ([#1346](https://github.com/siteboon/claudecodeui/issues/1346)) ([a6d50c8](https://github.com/siteboon/claudecodeui/commit/a6d50c84ca5f16872c4166fc4772af2dc8687e6b))
* **cursor:** stop reporting fresh logins as "Command timeout" ([#1494](https://github.com/siteboon/claudecodeui/issues/1494)) ([272a108](https://github.com/siteboon/claudecodeui/commit/272a10884a5a11e30667888318439b324895549b)), closes [#551](https://github.com/siteboon/claudecodeui/issues/551) [#551](https://github.com/siteboon/claudecodeui/issues/551)
* **desktop:** keep the app view sized to the window after maximize ([#1405](https://github.com/siteboon/claudecodeui/issues/1405)) ([4cd470f](https://github.com/siteboon/claudecodeui/commit/4cd470fac4d011dacab2a564272a0f72927396dc)), closes [#1194](https://github.com/siteboon/claudecodeui/issues/1194)
* **opencode:** compose the provider prefix into session model ids ([#1333](https://github.com/siteboon/claudecodeui/issues/1333)) ([544baff](https://github.com/siteboon/claudecodeui/commit/544baffe3c02106abb443f5c5f0b2b3d2bdc7b6b))
* **opencode:** hide child sessions ([#1344](https://github.com/siteboon/claudecodeui/issues/1344)) ([ed3f0bf](https://github.com/siteboon/claudecodeui/commit/ed3f0bfc0a45ee0b3aaddfd04de241c29335ff42))
* **providers:** strip ANSI escapes from OpenCode and Cursor stderr ([#1303](https://github.com/siteboon/claudecodeui/issues/1303)) ([f362080](https://github.com/siteboon/claudecodeui/commit/f36208036efd5aef8dbfd92d3f0db18986f45530))
* recover background-agent results and status, read-only temp browsing, clone-token redaction ([#1347](https://github.com/siteboon/claudecodeui/issues/1347)) ([557109a](https://github.com/siteboon/claudecodeui/commit/557109a2e98e833ad9cb6659ec89e97ccacdd024))
* **sessions:** show the Claude branch a resume will replay ([#1148](https://github.com/siteboon/claudecodeui/issues/1148)) ([#1378](https://github.com/siteboon/claudecodeui/issues/1378)) ([d1b0933](https://github.com/siteboon/claudecodeui/commit/d1b093303755236d48a3bd2402e24862413c39ef))
* **settings:** warn when an api key is bypassing the claude subscription login ([#1375](https://github.com/siteboon/claudecodeui/issues/1375)) ([c6468e1](https://github.com/siteboon/claudecodeui/commit/c6468e1311057cff3fb879dbad6376429f4338ed))
* **shell:** make the shell tab follow the light/dark theme ([#1428](https://github.com/siteboon/claudecodeui/issues/1428)) ([6828313](https://github.com/siteboon/claudecodeui/commit/6828313154523b5de9e2d37227189319f9281c04)), closes [#1335](https://github.com/siteboon/claudecodeui/issues/1335) [#1335](https://github.com/siteboon/claudecodeui/issues/1335)
* **sidebar:** let Running collapse project groups ([#1166](https://github.com/siteboon/claudecodeui/issues/1166)) ([7090a5d](https://github.com/siteboon/claudecodeui/commit/7090a5dbfdee7f0fae5fb17232300148c1963b94))
* upstream electron build bug ([5e73a49](https://github.com/siteboon/claudecodeui/commit/5e73a49b89b4f13766fc2e22723297a36e7dcef2))

### Performance

* **chat:** keep collapsed tool groups memoized across stream ticks ([#1386](https://github.com/siteboon/claudecodeui/issues/1386)) ([3576232](https://github.com/siteboon/claudecodeui/commit/3576232e03e7cd6f7097a045b9b9fa196c90d31d)), closes [#1050](https://github.com/siteboon/claudecodeui/issues/1050)

### Documentation

* add Indonesian README ([#1468](https://github.com/siteboon/claudecodeui/issues/1468)) ([5fd3de6](https://github.com/siteboon/claudecodeui/commit/5fd3de63573ce5e50496da177bdfff5b9110d945))

## [1.37.3](https://github.com/siteboon/claudecodeui/compare/v1.37.2...v1.37.3) (2026-09-08)

### New Features

* **chat:** recall sent messages with arrow keys in the composer ([#1238](https://github.com/siteboon/claudecodeui/issues/1238)) ([8f9a2e4](https://github.com/siteboon/claudecodeui/commit/8f9a2e43859821e9c41e4d90b8d16707f47927de))
* **chat:** unify provider workflows and improve transcript performance ([#1206](https://github.com/siteboon/claudecodeui/issues/1206)) ([99ea052](https://github.com/siteboon/claudecodeui/commit/99ea05259554c166fccab9e20dcf902f435fa54d))
* **codex:** expose GPT-6 Astra model ([#1289](https://github.com/siteboon/claudecodeui/issues/1289)) ([4e1190c](https://github.com/siteboon/claudecodeui/commit/4e1190ccec899aebeac898409e5cbd32e0cde647))
* **i18n:** connect remaining hardcoded UI strings to translations ([#1192](https://github.com/siteboon/claudecodeui/issues/1192)) ([5af0990](https://github.com/siteboon/claudecodeui/commit/5af0990386953e00b71c72d326e25b874d30a800))
* **sidebar:** draw a Conversations row the way a Projects row is drawn ([#1157](https://github.com/siteboon/claudecodeui/issues/1157)) ([7015ffc](https://github.com/siteboon/claudecodeui/commit/7015ffc8447b2de228f3d942585d29f4a9aeb955)), closes [#1206](https://github.com/siteboon/claudecodeui/issues/1206)

### Bug Fixes

* **agent:** read the model catalog's own shape, not a wrapper ([#1159](https://github.com/siteboon/claudecodeui/issues/1159)) ([25ddd76](https://github.com/siteboon/claudecodeui/commit/25ddd76820b5147a46d5b08d53f5d1f31e14d35a))
* **chat:** keep an option label containing ", " as one answer ([#1249](https://github.com/siteboon/claudecodeui/issues/1249)) ([61af329](https://github.com/siteboon/claudecodeui/commit/61af3295441581ecc7be70579af95fc046931a68))
* **claude:** ignore <synthetic> model placeholder when resolving session model ([#1207](https://github.com/siteboon/claudecodeui/issues/1207)) ([7b52e3c](https://github.com/siteboon/claudecodeui/commit/7b52e3ce1c8f0069f3f501bf56ad73b55f9bc7da))
* **editor:** syntax highlighting for .mts, .cts, .mjs and .cjs ([#1223](https://github.com/siteboon/claudecodeui/issues/1223)) ([aa2755b](https://github.com/siteboon/claudecodeui/commit/aa2755b852965b27e764f42120062966f9916502))
* **i18n:** add missing delete-dialog archive keys to all locales ([#1162](https://github.com/siteboon/claudecodeui/issues/1162)) ([1c61dc3](https://github.com/siteboon/claudecodeui/commit/1c61dc302ed556b5455255e6e1726eb2ab12e853))
* npm release it and README ([d27062e](https://github.com/siteboon/claudecodeui/commit/d27062ed2927d048195b88fa5bf54dc520bba49c))
* npm release-it and README ([125a293](https://github.com/siteboon/claudecodeui/commit/125a293f2a9315e1e60cc8805fa4d007fee7f7d7))
* **opencode:** list OpenCode Go models with reasoning variants ([#1265](https://github.com/siteboon/claudecodeui/issues/1265)) ([b7320c9](https://github.com/siteboon/claudecodeui/commit/b7320c91d197ef64d505312797cd5f7b21f5d705)), closes [#840](https://github.com/siteboon/claudecodeui/issues/840)
* **release:** expose npm publish failures ([#1271](https://github.com/siteboon/claudecodeui/issues/1271)) ([46973fc](https://github.com/siteboon/claudecodeui/commit/46973fc962e63ed31983689e50fe75f921745cda))
* **scheduled-messages:** interrupt a busy run instead of failing to send ([#1239](https://github.com/siteboon/claudecodeui/issues/1239)) ([c1be241](https://github.com/siteboon/claudecodeui/commit/c1be241bc41586478f3d15f4dc6a5a6399d40aa1))
* **sessions:** keep an archived session archived across a rescan ([#1220](https://github.com/siteboon/claudecodeui/issues/1220)) ([bfe7c49](https://github.com/siteboon/claudecodeui/commit/bfe7c495792b21f027f057f555c39e2edb24d095))
* **skills:** a plugin that ships commands keeps its skills too ([#1274](https://github.com/siteboon/claudecodeui/issues/1274)) ([b6083e0](https://github.com/siteboon/claudecodeui/commit/b6083e0bc84ea5d8063191a057c52b0f4b0088c9)), closes [#1273](https://github.com/siteboon/claudecodeui/issues/1273)

## [1.37.2](https://github.com/siteboon/claudecodeui/compare/v1.37.1...v1.37.2) (2026-08-18)

### Bug Fixes

* improve chat view and resolve bandwidth issue ([#1153](https://github.com/siteboon/claudecodeui/issues/1153)) ([0a2ad34](https://github.com/siteboon/claudecodeui/commit/0a2ad34365b7f01dcd01b87fe3f856844c0dc531))
* introduce fallback for update build failures ([0d51774](https://github.com/siteboon/claudecodeui/commit/0d5177491215c1c2a53ad23a30f7deec8de2e1af))

## [1.37.1](https://github.com/siteboon/claudecodeui/compare/v1.37.0...v1.37.1) (2026-08-13)

### New Features

* add provider session ID copy actions ([#1040](https://github.com/siteboon/claudecodeui/issues/1040)) ([428b105](https://github.com/siteboon/claudecodeui/commit/428b1052be3bb28611d2ef3fcd29cec5a9ca1397))
* **i18n:** add complete Spanish (es) translation ([#1090](https://github.com/siteboon/claudecodeui/issues/1090)) ([5fa87dd](https://github.com/siteboon/claudecodeui/commit/5fa87ddaf7c1c06c33c34f48a462743aa3877edf))
* **i18n:** complete Korean (ko) translation ([#997](https://github.com/siteboon/claudecodeui/issues/997)) ([59472c0](https://github.com/siteboon/claudecodeui/commit/59472c075eb2f28a48df9d9eff659ad823d31bd2))
* **plugins:** recommend Codex Usage plugin ([#1114](https://github.com/siteboon/claudecodeui/issues/1114)) ([ca92373](https://github.com/siteboon/claudecodeui/commit/ca92373dfead92f7f777093e72e9a118a97ff97a))
* **sidebar:** add recent conversation feed ([#1041](https://github.com/siteboon/claudecodeui/issues/1041)) ([015e892](https://github.com/siteboon/claudecodeui/commit/015e892c75e29b1771399691dbca3c8b466fa0b1))

### Bug Fixes

* **claude:** remove dead CLAUDE_CODE_STREAM_CLOSE_TIMEOUT workaround ([#1115](https://github.com/siteboon/claudecodeui/issues/1115)) ([ef3f798](https://github.com/siteboon/claudecodeui/commit/ef3f7980db15c89761c3a1aad8b608fff33789ad))
* don't recurse into system directories when building file trees ([#1074](https://github.com/siteboon/claudecodeui/issues/1074)) ([753a8c0](https://github.com/siteboon/claudecodeui/commit/753a8c0422685bafd4e878c44726f727357a3fb5))
* resolve @/ path aliases so the server test suite can load ([#1084](https://github.com/siteboon/claudecodeui/issues/1084)) ([74d3f8f](https://github.com/siteboon/claudecodeui/commit/74d3f8ffff6f315d2f2ceb240512aeb2d8b40464))
* **search:** match Claude transcripts by provider_session_id ([#1078](https://github.com/siteboon/claudecodeui/issues/1078)) ([9507694](https://github.com/siteboon/claudecodeui/commit/95076941533dc14f04d83917e1e7c04229e664c1))
* tolerate client clock skew before treating an auth token as expired ([#1085](https://github.com/siteboon/claudecodeui/issues/1085)) ([f0dca2d](https://github.com/siteboon/claudecodeui/commit/f0dca2d5e79c225f599e697bf9b55e839b152b78))
* update stale Sonnet 4.6 labels to Sonnet 5 in the Claude model picker ([#1036](https://github.com/siteboon/claudecodeui/issues/1036)) ([c2408f0](https://github.com/siteboon/claudecodeui/commit/c2408f0fc331fb267fdc9def954e55f71d019302))

## [1.37.0](https://github.com/siteboon/claudecodeui/compare/v1.36.3...v1.37.0) (2026-07-29)

### New Features

* numerous bugfixes and features ([#1037](https://github.com/siteboon/claudecodeui/issues/1037)) ([06e7ee9](https://github.com/siteboon/claudecodeui/commit/06e7ee9fb8c6afd1066566e8dc0e2c0c853a4990))

### Bug Fixes

* check CLAUDE_CODE_OAUTH_TOKEN in checkCredentials() ([#979](https://github.com/siteboon/claudecodeui/issues/979)) ([75ff8a5](https://github.com/siteboon/claudecodeui/commit/75ff8a5dcd0d63dced4c662bbf9433d7515d09da))

## [1.36.3](https://github.com/siteboon/claudecodeui/compare/v1.36.2...v1.36.3) (2026-07-15)

### Bug Fixes

* codex subagents should not appear in the sidebar ([283b558](https://github.com/siteboon/claudecodeui/commit/283b5586d2a6704d93ab7d0627ee947f8fef9809))
* remove node_env from electron ([f2a95d6](https://github.com/siteboon/claudecodeui/commit/f2a95d64982c3372abfb9ff144244c2383476bd3))

### Maintenance

* refresh better-sqlite3 lock ([#1027](https://github.com/siteboon/claudecodeui/issues/1027)) ([31645e3](https://github.com/siteboon/claudecodeui/commit/31645e3fdc63857d9970eae8abef8ecbc5122796))

## [1.36.2](https://github.com/siteboon/claudecodeui/compare/v1.36.1...v1.36.2) (2026-07-14)

### Bug Fixes

* bump @openai/codex-sdk to ^0.144.0 to support newer Codex models ([#1001](https://github.com/siteboon/claudecodeui/issues/1001)) ([038d960](https://github.com/siteboon/claudecodeui/commit/038d960c75b547f111751a39f28689ac66fca76d))
* harden docker cloudcli install ([123d244](https://github.com/siteboon/claudecodeui/commit/123d244a5143c3954d2f1c54240a5e683ca74a4e))
* validate X-Refreshed-Token before storing it as the auth token ([#971](https://github.com/siteboon/claudecodeui/issues/971)) ([5884573](https://github.com/siteboon/claudecodeui/commit/5884573a6975f53381759a28280afd9c8bb332c4))

## [1.36.1](https://github.com/siteboon/claudecodeui/compare/v1.36.0...v1.36.1) (2026-07-08)

### New Features

* **redesign:** skills and MCP action controls in settings ([#942](https://github.com/siteboon/claudecodeui/issues/942)) ([41e0d30](https://github.com/siteboon/claudecodeui/commit/41e0d309e06edda14abc6912ade5c2f9d4a90984))

## [](https://github.com/siteboon/claudecodeui/compare/v1.35.1...vnull) (2026-07-03)

### New Features

* add Claude and Codex effort controls ([#943](https://github.com/siteboon/claudecodeui/issues/943)) ([d272922](https://github.com/siteboon/claudecodeui/commit/d272922d87e4ee74bf8b0fdeac83b2c1e77973f3))

## [1.35.1](https://github.com/siteboon/claudecodeui/compare/v1.35.0...v1.35.1) (2026-07-01)

### Bug Fixes

* preview video on new tab ([#933](https://github.com/siteboon/claudecodeui/issues/933)) ([2ebe64f](https://github.com/siteboon/claudecodeui/commit/2ebe64f21874f45f6c8747310be874ae7342c61c))
* remove obsolete semantic helper release jobs ([1e16f1f](https://github.com/siteboon/claudecodeui/commit/1e16f1f0854e347aa333434638d64f2b167d9a9d))
* resolve mobile shell issues ([#923](https://github.com/siteboon/claudecodeui/issues/923)) ([b6cf333](https://github.com/siteboon/claudecodeui/commit/b6cf33308da996f8169580a4b5b74e3c5f38e447))

### Maintenance

* remove computer use ([6761f31](https://github.com/siteboon/claudecodeui/commit/6761f31a56fe82d82c7e0c079b4891e7d5a81817))

## [1.35.0](https://github.com/siteboon/claudecodeui/compare/v1.34.0...v1.35.0) (2026-06-29)

### New Features

* add Electron desktop app ([97c9b67](https://github.com/siteboon/claudecodeui/commit/97c9b67bfc2d803560cd1559a4e79eea9731c7b5))
* **chat:** derive activity indicator from per-session state and unify provider lifecycle events ([afc717e](https://github.com/siteboon/claudecodeui/commit/afc717e69e67f53173c30d2230722236f9180d39))
* **chat:** unify session gateway with stable IDs and a single WS protocol ([f5eac2e](https://github.com/siteboon/claudecodeui/commit/f5eac2ec12c8575bf80202fafe807d9e04720105))
* **i18n:** add French (fr) locale ([#878](https://github.com/siteboon/claudecodeui/issues/878)) ([f319d2c](https://github.com/siteboon/claudecodeui/commit/f319d2cf8d61452deaf6adf345494dd3e6898284))
* play sound for pending tool requests ([#918](https://github.com/siteboon/claudecodeui/issues/918)) ([c947eaa](https://github.com/siteboon/claudecodeui/commit/c947eaaee5fbc959563efb917f4ec7c88847dd6b))
* render changelog as markdown in version upgrade modal ([6a53c31](https://github.com/siteboon/claudecodeui/commit/6a53c31e907fffa79320997c27f99660c946b4a6))
* **sidebar:** improve running session state tracking ([591b18e](https://github.com/siteboon/claudecodeui/commit/591b18e9e343fda23affe100a53911f76aaa8f57))
* **skills:** add provider skill management ([#909](https://github.com/siteboon/claudecodeui/issues/909)) ([c5fe127](https://github.com/siteboon/claudecodeui/commit/c5fe127958d830eee19d008d8634c0e7d77fe1b9))
* **version:** warn when the server was updated but not restarted ([#898](https://github.com/siteboon/claudecodeui/issues/898)) ([f6326c8](https://github.com/siteboon/claudecodeui/commit/f6326c8082dfbe8a65dcdb836d3e71c635594c26))

### Bug Fixes

* changes provider logos to svg for fast load ([7bed675](https://github.com/siteboon/claudecodeui/commit/7bed675ad5fd1ecf7912d1a04afe9db5b1032823))
* **chat:** prevent chat interface crash on malformed AskUserQuestion payload ([#920](https://github.com/siteboon/claudecodeui/issues/920)) ([ed4ae31](https://github.com/siteboon/claudecodeui/commit/ed4ae3114aafc1d4ecb0b621eaf9d3b26dbca5b1))
* **chat:** prevent normalizeInlineCodeFences from breaking adjacent fenced code blocks ([#903](https://github.com/siteboon/claudecodeui/issues/903)) ([4712431](https://github.com/siteboon/claudecodeui/commit/4712431be81718dfb559ef43d7d7d5315bf4e01a))
* **chat:** sort messages appropriately ([123ae31](https://github.com/siteboon/claudecodeui/commit/123ae310207fe5969c3b313f62b9dee27e5d7489))
* **claude-sync:** skip subagent transcripts to prevent main session corruption ([#854](https://github.com/siteboon/claudecodeui/issues/854)) ([a12ca8e](https://github.com/siteboon/claudecodeui/commit/a12ca8eed373ef56cd37fbdd097845eaab34dee9))
* correct notification session id ([881e72d](https://github.com/siteboon/claudecodeui/commit/881e72d4a00ec9c1a5e1ae4799bffa900f27c1f8))
* create one unified function for frontend session processing ([677d330](https://github.com/siteboon/claudecodeui/commit/677d330981ef29a856f09e62b9f69bac0fa580d4))
* **i18n:** add missing sidebar message keys to all locales ([#896](https://github.com/siteboon/claudecodeui/issues/896)) ([7ca3556](https://github.com/siteboon/claudecodeui/commit/7ca355651f0a805965bc27af3d75def626c5fb96))
* keep running-session polling active ([39b0473](https://github.com/siteboon/claudecodeui/commit/39b0473e38201c29ff1e5388946452d2eed44527))
* normalize project session payloads ([d0adddb](https://github.com/siteboon/claudecodeui/commit/d0adddbbdafecfd5713a8ac5b95c87a8f7fc54f8))
* **opencode:** bind watcher sessions to app rows early ([5b9adbb](https://github.com/siteboon/claudecodeui/commit/5b9adbbdee8561439a27ad90744388225823427b))
* **opencode:** pass workspace dir explicitly ([416a737](https://github.com/siteboon/claudecodeui/commit/416a737d76e654d2fc649206c2b921a7db150775))
* recover pending permission requests ([56b2e14](https://github.com/siteboon/claudecodeui/commit/56b2e1405967c50301d0c773567349763edc8560))
* remove provider specific token usage calculator ([2abb456](https://github.com/siteboon/claudecodeui/commit/2abb45636b5e1109733cfa58c8ab92fd4c812165))
* resolve session provider on backend reads ([9fb2d91](https://github.com/siteboon/claudecodeui/commit/9fb2d91b26bef9579337d953a29718802c466fed))
* **sessions:** canonicalize sidebar ids and timestamps ([3bbb42c](https://github.com/siteboon/claudecodeui/commit/3bbb42c23324c3cbb5587f2bcab09b1dc23086a8))
* **shell:** prioritize user npm binaries ([#913](https://github.com/siteboon/claudecodeui/issues/913)) ([4a503b1](https://github.com/siteboon/claudecodeui/commit/4a503b1dc87ff58821670c8bfb1d8a8c1dab2bcf))
* **shell:** use correct session id ([89f0524](https://github.com/siteboon/claudecodeui/commit/89f05247eddec4fe53bd1616c6a5563e3ae2427a))
* **sidebar:** align session status controls across layouts ([1b336e9](https://github.com/siteboon/claudecodeui/commit/1b336e9aa9d2cccf0676d852815d9ba613ac04d2))
* upgrade gemini logo ([9cb2afd](https://github.com/siteboon/claudecodeui/commit/9cb2afd67eb25a4f869b88abcf86f7748b2b6d71))
* voice tts format settings ([#919](https://github.com/siteboon/claudecodeui/issues/919)) ([591e8e7](https://github.com/siteboon/claudecodeui/commit/591e8e7642589b0584f9b29b46b881aaab54624e))

### Documentation

* update available plugin readmes ([f549bd9](https://github.com/siteboon/claudecodeui/commit/f549bd99e7106362a27cf4ccee6e9d434b8b5363))
* update session activity guard comment ([e23e6af](https://github.com/siteboon/claudecodeui/commit/e23e6af06a44cc4b016df5778984602d49e52629))

### Maintenance

* add github issues board plugin ([21b0f14](https://github.com/siteboon/claudecodeui/commit/21b0f14e7a86f257c65484742c43b9f85152b32c))
* add more plugins list ([bc34085](https://github.com/siteboon/claudecodeui/commit/bc34085af9912da8d8592881a5845cff84a53f7d))
* move tests to appropriate folder ([d7a38a5](https://github.com/siteboon/claudecodeui/commit/d7a38a567a5e9039935353a886310b3c32b25a79))
* move tests to appropriate folder ([c6c153e](https://github.com/siteboon/claudecodeui/commit/c6c153e7f2a60572b08d687b59f010b4ad4f5d72))
* remove a log ([00e526b](https://github.com/siteboon/claudecodeui/commit/00e526b6e90ee0baf09ebf48873bc10824ab80ba))
* remove unused modelConstants from the project ([92de0ed](https://github.com/siteboon/claudecodeui/commit/92de0ed6137bf4571056deb3b930cc9fd22e2a08))
* upgrade gemini models ([3d94821](https://github.com/siteboon/claudecodeui/commit/3d948217ef3084e764171ebc5dda55f663150b2c))

## [](https://github.com/siteboon/claudecodeui/compare/v1.33.3...vnull) (2026-06-09)

### New Features

* adding Fable 5 in claude code ([ce327b6](https://github.com/siteboon/claudecodeui/commit/ce327b6fa9329aa3e9a3a1da7225ca01d3b06ac5))

## [1.33.3](https://github.com/siteboon/claudecodeui/compare/v1.33.2...v1.33.3) (2026-06-09)

### New Features

* add file tree upload progress ([c235b05](https://github.com/siteboon/claudecodeui/commit/c235b05e1d3b626667dba4043b685512e3cd3d5d))
* signal when chat runs complete ([d70dc07](https://github.com/siteboon/claudecodeui/commit/d70dc077bfbbfcf2ff4fa5514fabf7b4485861fa))

### Bug Fixes

* address notification review feedback ([602e6ad](https://github.com/siteboon/claudecodeui/commit/602e6ad4acba612a7ea66fb3bc7485054f5675ee))
* align prism plugin name and id with manifest.json ([ca8fd0e](https://github.com/siteboon/claudecodeui/commit/ca8fd0ee235b6a3210157bd0d9af83024d4a2248))
* **chat:** re-anchor initial scroll across lazy content reflow ([33a4e72](https://github.com/siteboon/claudecodeui/commit/33a4e72ca4f84df60aadfc4ff3f3467d6f5ae948))
* keep editor toolbar in view on long unwrapped lines ([beae8c6](https://github.com/siteboon/claudecodeui/commit/beae8c6513daa7518b9de40d8bfde3bf08e7bc87))
* **sandbox:** prevent server SIGHUP on sbx exec exit ([#792](https://github.com/siteboon/claudecodeui/issues/792)) ([f4a1614](https://github.com/siteboon/claudecodeui/commit/f4a1614a0a4ab4b65e8368d5e4221f015cb7555d)), closes [#791](https://github.com/siteboon/claudecodeui/issues/791)
* slash command suggestions trigger at any / in input, not only at start ([#843](https://github.com/siteboon/claudecodeui/issues/843)) ([f7c0024](https://github.com/siteboon/claudecodeui/commit/f7c0024fe15057ad049c71e15e88adb482a4497f))
* update naming convention ([3cd8995](https://github.com/siteboon/claudecodeui/commit/3cd89956ba06f0fc3e17d349b0c50baab4012658))

### Maintenance

* add prism plugin ([01dbe2a](https://github.com/siteboon/claudecodeui/commit/01dbe2a8bfcb3b265995f01f905b218d5f576f7b))

## [1.33.2](https://github.com/siteboon/claudecodeui/compare/v1.33.1...v1.33.2) (2026-06-08)

### New Features

* **chat:** open cost modal from token usage ([f238050](https://github.com/siteboon/claudecodeui/commit/f238050b85c3b99a702a8635059735e1a3b3a4f4))
* **i18n:** add Traditional Chinese (zh-TW) locale ([#773](https://github.com/siteboon/claudecodeui/issues/773)) ([c21a9f4](https://github.com/siteboon/claudecodeui/commit/c21a9f45610eb1eeb650d8e6cf8650e798f77f6f))

### Bug Fixes

* do not show model description in chat view ([d638a89](https://github.com/siteboon/claudecodeui/commit/d638a8982c7f75b08fc7f65f01d6d54989c790d1))
* include Claude cache tokens in usage ([ed9cdf0](https://github.com/siteboon/claudecodeui/commit/ed9cdf01145fa0d063580bb76d30cfa7ee67af86))

## [1.33.1](https://github.com/siteboon/claudecodeui/compare/v1.33.0...v1.33.1) (2026-06-05)

### New Features

* **chat:** auto-detect text direction for RTL languages ([#729](https://github.com/siteboon/claudecodeui/issues/729)) ([fa9eaf5](https://github.com/siteboon/claudecodeui/commit/fa9eaf5573a6f870a19fb62ab430ffd87c466582))

### Bug Fixes

* file tree concurrency ([#828](https://github.com/siteboon/claudecodeui/issues/828)) ([ebb0e59](https://github.com/siteboon/claudecodeui/commit/ebb0e59e8023c0a8040d168a5adffb7102e80561))
* load claude models directly from provider ([cdcac18](https://github.com/siteboon/claudecodeui/commit/cdcac182d458a24908777568979c8e756f94428c))
* plugin svg icon sanitization ([#817](https://github.com/siteboon/claudecodeui/issues/817)) ([d9e9df1](https://github.com/siteboon/claudecodeui/commit/d9e9df183f462c88c3b60975eb8254faa9168717))
* recognize claude auth token env ([#818](https://github.com/siteboon/claudecodeui/issues/818)) ([43c33d5](https://github.com/siteboon/claudecodeui/commit/43c33d5cb1b41835dfe3bccd450c5a9c2441509b))
* redact websocket auth token in logs ([#827](https://github.com/siteboon/claudecodeui/issues/827)) ([14ddbc7](https://github.com/siteboon/claudecodeui/commit/14ddbc7c57a01da9fb65fd87d8588532b11833fa))
* remove thinking mode ([#835](https://github.com/siteboon/claudecodeui/issues/835)) ([2149b87](https://github.com/siteboon/claudecodeui/commit/2149b8776b7ebfec0eace413f4fc527ccb2324c0))
* **shell:** disconnect and restart buttons ([#831](https://github.com/siteboon/claudecodeui/issues/831)) ([ef2fd48](https://github.com/siteboon/claudecodeui/commit/ef2fd48b46452d4b9e2bf1f5e3c30fafe19f27f2))
* show Claude tool result errors ([bb8db58](https://github.com/siteboon/claudecodeui/commit/bb8db5815c2d20ee4fbfa02d14c886a56ef352e0))
* **vite:** proxy /plugin-ws WebSocket requests to the backend in dev ([#757](https://github.com/siteboon/claudecodeui/issues/757)) ([96b16b4](https://github.com/siteboon/claudecodeui/commit/96b16b42e4f807d04ec743a5a4117a37a3f5e0d9))
* **websocket:** add 30s server-side heartbeat to prevent proxy idle disconnects ([#770](https://github.com/siteboon/claudecodeui/issues/770)) ([2edfef2](https://github.com/siteboon/claudecodeui/commit/2edfef2e3f4271c29ae8670df9dd382a9eef7c3c)), closes [#769](https://github.com/siteboon/claudecodeui/issues/769)
* **websocket:** reset unmountedRef on each effect re-run so token refresh reconnects ([#721](https://github.com/siteboon/claudecodeui/issues/721)) ([f082cdc](https://github.com/siteboon/claudecodeui/commit/f082cdc63bd0de90f8b3da1df6071e91ab545831))

### Documentation

* add nginx subpath deployment template ([#820](https://github.com/siteboon/claudecodeui/issues/820)) ([3ec76b5](https://github.com/siteboon/claudecodeui/commit/3ec76b5bb15a13cec41056f4c9b9c425195022fa))

### Maintenance

* update Claude fallback models ([94785bf](https://github.com/siteboon/claudecodeui/commit/94785bfa579d1f39a2bee0f9dd0f09fd0243bc79))
* update package-lock.json ([c90b341](https://github.com/siteboon/claudecodeui/commit/c90b34108e86a3effdb5c6979ea7b1692d2b9da0))

## [](https://github.com/siteboon/claudecodeui/compare/v1.32.0...vnull) (2026-06-01)

### New Features

* add opencode support ([#762](https://github.com/siteboon/claudecodeui/issues/762)) ([374e9de](https://github.com/siteboon/claudecodeui/commit/374e9de71934c41ce2c19c796e35a19234b240ec))
* **sidebar:** tooltip for the active-session indicator dot ([#782](https://github.com/siteboon/claudecodeui/issues/782)) ([27e509a](https://github.com/siteboon/claudecodeui/commit/27e509a9b8bb25c35ae0abbda44c536e15c332c8))

### Bug Fixes

* **chat:** prevent double send on mobile by removing redundant submit handlers ([#719](https://github.com/siteboon/claudecodeui/issues/719)) ([dbc41dc](https://github.com/siteboon/claudecodeui/commit/dbc41dc91dbf1fb54f92f5536d64646b4e924f31))
* preserve WebSocket frame type in plugin proxy ([#594](https://github.com/siteboon/claudecodeui/issues/594)) ([36b860e](https://github.com/siteboon/claudecodeui/commit/36b860e322454df62ebf5309018590b596e6b913)), closes [CoderLuii/HolyClaude#11](https://github.com/CoderLuii/HolyClaude/issues/11)
* refine token usage reporting ([#807](https://github.com/siteboon/claudecodeui/issues/807)) ([38bf21d](https://github.com/siteboon/claudecodeui/commit/38bf21ddf554ed28676d86b5221c25adf6f07afd))
* refresh Claude auth status after login flow ([#617](https://github.com/siteboon/claudecodeui/issues/617)) ([1e125f3](https://github.com/siteboon/claudecodeui/commit/1e125f3db5248399cd50dc3d40b1f8f44cf7ccb6))
* **sidebar:** keep session rename input visible while editing ([#781](https://github.com/siteboon/claudecodeui/issues/781)) ([951f587](https://github.com/siteboon/claudecodeui/commit/951f58751c152fbbb3f8b3ce3c814c06c061de18))

### Styling

* fix project star button location by replacing folder icon ([#793](https://github.com/siteboon/claudecodeui/issues/793)) ([295bad9](https://github.com/siteboon/claudecodeui/commit/295bad9c006b669878cbf52940794f29f7370178))

## [1.32.0](https://github.com/siteboon/claudecodeui/compare/v1.31.5...v1.32.0) (2026-05-13)

### Bug Fixes

* add clarification on auto mode ([392c73b](https://github.com/siteboon/claudecodeui/commit/392c73b6933600ea8a589c5d4eff5f7b830f99c5))
* enhance regex to correctly parse wrapper file paths for claude.exe ([#741](https://github.com/siteboon/claudecodeui/issues/741)) ([beb0a50](https://github.com/siteboon/claudecodeui/commit/beb0a50413beddfb16f6b49103e1b6b80567cb90))

## [1.31.5](https://github.com/siteboon/claudecodeui/compare/v1.31.4...v1.31.5) (2026-04-30)

### New Features

* add auto mode to claude code ([3f71d49](https://github.com/siteboon/claudecodeui/commit/3f71d4932b05dfedcdf816e2a3d7d0cd69c4f566))

## [1.31.4](https://github.com/siteboon/claudecodeui/compare/v1.31.3...v1.31.4) (2026-04-30)

### Bug Fixes

* bump codex sdk to latest version ([658421c](https://github.com/siteboon/claudecodeui/commit/658421c1c44ec4eb58b69ec7b1844a9fba11a3f3))

## [1.31.3](https://github.com/siteboon/claudecodeui/compare/v1.31.2...v1.31.3) (2026-04-30)

## [1.31.2](https://github.com/siteboon/claudecodeui/compare/v1.31.0...v1.31.2) (2026-04-30)

### Bug Fixes

* migrations for new sqlite schema ([0753c04](https://github.com/siteboon/claudecodeui/commit/0753c047837dab17b86ae4453027e30b465870f8))

## [1.31.0](https://github.com/siteboon/claudecodeui/compare/v1.30.0...v1.31.0) (2026-04-30)

### Bug Fixes

* **/status:** use CLAUDE_MODELS.DEFAULT instead of stale 'claude-sonnet-4.5' fallback ([#723](https://github.com/siteboon/claudecodeui/issues/723)) ([b4a39c7](https://github.com/siteboon/claudecodeui/commit/b4a39c729710a6294c62eb742e99e05f3e3914e9))

## [1.30.0](https://github.com/siteboon/claudecodeui/compare/v1.29.5...v1.30.0) (2026-04-21)

### New Features

* **i18n:** add Italian language support ([#677](https://github.com/siteboon/claudecodeui/issues/677)) ([86b6545](https://github.com/siteboon/claudecodeui/commit/86b6545c3505475ac2de0cec75cc8f86ab22aceb))
* **i18n:** add Turkish (tr) language support ([#678](https://github.com/siteboon/claudecodeui/issues/678)) ([89b754d](https://github.com/siteboon/claudecodeui/commit/89b754d186b68f3df8aa439a2d535644406066f0)), closes [#384](https://github.com/siteboon/claudecodeui/issues/384) [#514](https://github.com/siteboon/claudecodeui/issues/514) [#525](https://github.com/siteboon/claudecodeui/issues/525) [#534](https://github.com/siteboon/claudecodeui/issues/534)
* introduce opus 4.7 ([#682](https://github.com/siteboon/claudecodeui/issues/682)) ([c5e55ad](https://github.com/siteboon/claudecodeui/commit/c5e55adc89d0316675f90a927aa40d115958ae9f))

### Bug Fixes

* iOS scrolling main chat area ([3969135](https://github.com/siteboon/claudecodeui/commit/3969135bd427fbf48f29bb3dbfedb47791ca78dc))
* migrate PlanDisplay raw params from native details to Collapsible primitive ([fc3504e](https://github.com/siteboon/claudecodeui/commit/fc3504eaed8ca7ed9214838d148ea385b8352c31))
* precise Claude SDK denial message detection in deriveToolStatus ([09dcea0](https://github.com/siteboon/claudecodeui/commit/09dcea05fbc8c208d931aa1f08618f0e8087392f))
* reduce size of permission mode button tap target and provider selector on  mobile ([457ca0d](https://github.com/siteboon/claudecodeui/commit/457ca0daabcaa8397f4375ee8aa2671336b648ff))
* small mobile respnosive fixes ([25820ed](https://github.com/siteboon/claudecodeui/commit/25820ed995c1b813b1f9ed073097b08eb1d902ec))
* small mobile respnosive fixes ([c471b5d](https://github.com/siteboon/claudecodeui/commit/c471b5d3fa6ce1968adb4cf87a15ac0e18febd20))

### Refactoring

* add primitives, plan mode display, and new session model selector ([7763e60](https://github.com/siteboon/claudecodeui/commit/7763e60fb32e34742058c055c57664a503a34d1d))
* chat composer new design ([5758bee](https://github.com/siteboon/claudecodeui/commit/5758bee8a038ed50073dba882108617959dda82c))
* queue primitive, tool status badges, and tool display cleanup ([ec0ff97](https://github.com/siteboon/claudecodeui/commit/ec0ff974cba213a1100b2a071b8ba533e812fe82))

### Maintenance

* add docker sandbox action ([fa5a238](https://github.com/siteboon/claudecodeui/commit/fa5a23897c086bcacf1cf5d926c650f98a0f2222))

## [1.29.5](https://github.com/siteboon/claudecodeui/compare/v1.29.4...v1.29.5) (2026-04-16)

### Bug Fixes

* update node-pty to latest version ([6a13e17](https://github.com/siteboon/claudecodeui/commit/6a13e1773b145049ade512aa6e5cac21c2e5c4de))

## [1.29.4](https://github.com/siteboon/claudecodeui/compare/v1.29.3...v1.29.4) (2026-04-16)

### New Features

* deleting from sidebar will now ask whether to remove all data as well ([e9c7a50](https://github.com/siteboon/claudecodeui/commit/e9c7a5041c31a6f7b2032f06abe19c52d3d4cd8c))

### Bug Fixes

* pass pathToClaudeCodeExecutable to SDK when CLAUDE_CLI_PATH is set ([4c106a5](https://github.com/siteboon/claudecodeui/commit/4c106a5083d90989bbeedaefdbb68f5b3fa6fd58)), closes [#468](https://github.com/siteboon/claudecodeui/issues/468)

### Refactoring

* remove the sqlite3 dependency ([2895208](https://github.com/siteboon/claudecodeui/commit/289520814cf3ca36403056739ef22021f78c6033))
* **server:** extract URL detection and color utils from index.js ([#657](https://github.com/siteboon/claudecodeui/issues/657)) ([63e996b](https://github.com/siteboon/claudecodeui/commit/63e996bb77cfa97b1f55f6bdccc50161a75a3eee))

### Maintenance

* upgrade commit lint to 20.5.0 ([0948601](https://github.com/siteboon/claudecodeui/commit/09486016e67d97358c228ebc6eb4502ccb0012e4))

## [1.29.3](https://github.com/siteboon/claudecodeui/compare/v1.29.2...v1.29.3) (2026-04-15)

### Bug Fixes

* **version-upgrade-modal:** implement reload countdown and update UI messages ([#655](https://github.com/siteboon/claudecodeui/issues/655)) ([6413042](https://github.com/siteboon/claudecodeui/commit/641304242d7705b54aab65faa4a7673438c92c60))

### Maintenance

* remove unused route (migrated to providers already) ([31f28a2](https://github.com/siteboon/claudecodeui/commit/31f28a2c183f6ead50941027632d7ab64b7bb2d4))

## [1.29.2](https://github.com/siteboon/claudecodeui/compare/v1.29.1...v1.29.2) (2026-04-14)

### Bug Fixes

* **sandbox:** use backgrounded sbx run to keep sandbox  alive ([9b11c03](https://github.com/siteboon/claudecodeui/commit/9b11c034d9a19710a23b56c62dcf07c21a17bd97))

## [1.29.1](https://github.com/siteboon/claudecodeui/compare/v1.29.0...v1.29.1) (2026-04-14)

### Bug Fixes

* add latest tag to docker npx command and change the detach mode to work without spawn ([4a56972](https://github.com/siteboon/claudecodeui/commit/4a569725dae320a505753359d8edfd8ca79f0fd7))

## [1.29.0](https://github.com/siteboon/claudecodeui/compare/v1.28.1...v1.29.0) (2026-04-14)

### New Features

* adding docker sandbox environments ([13e97e2](https://github.com/siteboon/claudecodeui/commit/13e97e2c71254de7a60afb5495b21064c4bc4241))

### Bug Fixes

* **thinking-mode:** fix dropdown positioning ([#646](https://github.com/siteboon/claudecodeui/issues/646)) ([c7a5baf](https://github.com/siteboon/claudecodeui/commit/c7a5baf1479404bd40e23aa58bd9f677df9a04c6))

### Maintenance

* update release flow node version ([e2459cb](https://github.com/siteboon/claudecodeui/commit/e2459cb0f8b35f54827778a7b444e6c3ca326506))

## [1.28.1](https://github.com/siteboon/claudecodeui/compare/v1.28.0...v1.28.1) (2026-04-10)

### New Features

* add branding, community links, GitHub star badge, and About settings tab ([2207d05](https://github.com/siteboon/claudecodeui/commit/2207d05c1ca229214aa9c2e2c9f4d0827d421574))

### Bug Fixes

* corrupted binary downloads ([#634](https://github.com/siteboon/claudecodeui/issues/634)) ([e61f8a5](https://github.com/siteboon/claudecodeui/commit/e61f8a543d63fe7c24a04b3d2186085a06dcbcdb))
* **ui:** remove mobile bottom nav, unify processing indicator, and improve tooltip behavior on mobile ([#632](https://github.com/siteboon/claudecodeui/issues/632)) ([a8dab0e](https://github.com/siteboon/claudecodeui/commit/a8dab0edcf949ae610820bae9500c433781f7c73))

### Refactoring

* remove unused whispher transcribe logic ([#637](https://github.com/siteboon/claudecodeui/issues/637)) ([590dd42](https://github.com/siteboon/claudecodeui/commit/590dd42649424ab990353fcf59ce0965036d3d25))

## [1.28.0](https://github.com/siteboon/claudecodeui/compare/v1.27.1...v1.28.0) (2026-04-03)

### New Features

* adding session resume in the api ([8f1042c](https://github.com/siteboon/claudecodeui/commit/8f1042cf256be282f009adcceeb55ab2dddf3fba))
* moving new session button higher ([1628868](https://github.com/siteboon/claudecodeui/commit/16288684702dec894cf054291ca3d545ddb8214b))

### Maintenance

* changing package name to @cloudcli-ai/cloudcli ([ef51de2](https://github.com/siteboon/claudecodeui/commit/ef51de259ea2b963bc15f058b084e11220bc216a))

## [1.27.1](https://github.com/siteboon/claudecodeui/compare/v1.26.3...v1.27.1) (2026-03-29)

### Bug Fixes

* prevent split on undefined（[#491](https://github.com/siteboon/claudecodeui/issues/491)） ([#563](https://github.com/siteboon/claudecodeui/issues/563)) ([b54cdf8](https://github.com/siteboon/claudecodeui/commit/b54cdf8168fc224e9907796e4229ae8ed34e6885))

### Maintenance

* add release-it github action ([42a1313](https://github.com/siteboon/claudecodeui/commit/42a131389a6954df0d2c3bedd2cb6d3406c5ebc1))
* add terminal plugin in the plugins list ([004135e](https://github.com/siteboon/claudecodeui/commit/004135ef0187023e1da29c4a7137a28a42ebf9af))
* release tokens ([f1063fd](https://github.com/siteboon/claudecodeui/commit/f1063fd33964ccb517f5ebcdd14526ed162e1138))
* relicense to AGPL-3.0-or-later ([27cd124](https://github.com/siteboon/claudecodeui/commit/27cd12432b7d3237981f86acd9cc99532d843d4a))

## [1.26.3](https://github.com/siteboon/claudecodeui/compare/v1.26.2...v1.26.3) (2026-03-22)

## [1.26.2](https://github.com/siteboon/claudecodeui/compare/v1.26.0...v1.26.2) (2026-03-21)

### Bug Fixes

* change SW cache mechanism ([17d6ec5](https://github.com/siteboon/claudecodeui/commit/17d6ec54af18d333c8b04d2ffc64793e688d996e))
* claude auth changes and adding copy on mobile ([a41d2c7](https://github.com/siteboon/claudecodeui/commit/a41d2c713e87d56f23d5884585b4bb43c43a250a))

## [1.26.0](https://github.com/siteboon/claudecodeui/compare/v1.25.2...v1.26.0) (2026-03-20)

### New Features

* add German (Deutsch) language support ([#525](https://github.com/siteboon/claudecodeui/issues/525)) ([a7299c6](https://github.com/siteboon/claudecodeui/commit/a7299c68237908c752d504c2e8eea91570a30203))
* add WebSocket proxy for plugin backends ([#553](https://github.com/siteboon/claudecodeui/issues/553)) ([88c60b7](https://github.com/siteboon/claudecodeui/commit/88c60b70b031798d51ce26c8f080a0f64d824b05))
* Browser autofill support for login form ([#521](https://github.com/siteboon/claudecodeui/issues/521)) ([72ff134](https://github.com/siteboon/claudecodeui/commit/72ff134b315b7a1d602f3cc7dd60d47c1c1c34af))
* git panel redesign ([#535](https://github.com/siteboon/claudecodeui/issues/535)) ([adb3a06](https://github.com/siteboon/claudecodeui/commit/adb3a06d7e66a6d2dbcdfb501615e617178314af))
* introduce notification system and claude notifications ([#450](https://github.com/siteboon/claudecodeui/issues/450)) ([45e71a0](https://github.com/siteboon/claudecodeui/commit/45e71a0e73b368309544165e4dcf8b7fd014e8dd))
* **refactor:** move plugins to typescript ([#557](https://github.com/siteboon/claudecodeui/issues/557)) ([612390d](https://github.com/siteboon/claudecodeui/commit/612390db536417e2f68c501329bfccf5c6795e45))
* unified message architecture with provider adapters and session store ([#558](https://github.com/siteboon/claudecodeui/issues/558)) ([a4632dc](https://github.com/siteboon/claudecodeui/commit/a4632dc4cec228a8febb7c5bae4807c358963678))

### Bug Fixes

* detect Claude auth from settings env ([#527](https://github.com/siteboon/claudecodeui/issues/527)) ([95bcee0](https://github.com/siteboon/claudecodeui/commit/95bcee0ec459f186d52aeffe100ac1a024e92909))
* remove /exit command from claude login flow during onboarding ([#552](https://github.com/siteboon/claudecodeui/issues/552)) ([4de8b78](https://github.com/siteboon/claudecodeui/commit/4de8b78c6db5d8c2c402afce0f0b4cc16d5b6496))

### Documentation

* add German language link to all README files ([#534](https://github.com/siteboon/claudecodeui/issues/534)) ([1d31c3e](https://github.com/siteboon/claudecodeui/commit/1d31c3ec8309b433a041f3099955addc8c136c35))
* **readme:** hotfix and improve for README.jp.md ([#550](https://github.com/siteboon/claudecodeui/issues/550)) ([7413c2c](https://github.com/siteboon/claudecodeui/commit/7413c2c78422c308ac949e6a83c3e9216b24b649))
* **README:** update translations with CloudCLI branding and feature restructuring ([#544](https://github.com/siteboon/claudecodeui/issues/544)) ([14aef73](https://github.com/siteboon/claudecodeui/commit/14aef73cc6085fbb519fe64aea7cac80b7d51285))

## [1.25.2](https://github.com/siteboon/claudecodeui/compare/v1.25.0...v1.25.2) (2026-03-11)

### New Features

* **i18n:** localize plugin settings for all languages ([#515](https://github.com/siteboon/claudecodeui/issues/515)) ([621853c](https://github.com/siteboon/claudecodeui/commit/621853cbfb4233b34cb8cc2e1ed10917ba424352))

### Bug Fixes

* codeql user value provided path validation ([aaa14b9](https://github.com/siteboon/claudecodeui/commit/aaa14b9fc0b9b51c4fb9d1dba40fada7cbbe0356))
* numerous bugs ([#528](https://github.com/siteboon/claudecodeui/issues/528)) ([a77f213](https://github.com/siteboon/claudecodeui/commit/a77f213dd5d0b2538dea091ab8da6e55d2002f2f))
* **security:** disable executable gray-matter frontmatter in commands ([b9c902b](https://github.com/siteboon/claudecodeui/commit/b9c902b016f411a942c8707dd07d32b60bad087c))
* session reconnect catch-up, always-on input, frozen session recovery ([#524](https://github.com/siteboon/claudecodeui/issues/524)) ([4d8fb6e](https://github.com/siteboon/claudecodeui/commit/4d8fb6e30aa03d7cdb92bd62b7709422f9d08e32))

### Refactoring

* new settings page design and new pill component ([8ddeeb0](https://github.com/siteboon/claudecodeui/commit/8ddeeb0ce8d0642560bd3fa149236011dc6e3707))

## [1.25.0](https://github.com/siteboon/claudecodeui/compare/v1.24.0...v1.25.0) (2026-03-10)

### New Features

* add copy as text or markdown feature for assistant messages ([#519](https://github.com/siteboon/claudecodeui/issues/519)) ([1dc2a20](https://github.com/siteboon/claudecodeui/commit/1dc2a205dc2a3cbf960625d7669c7c63a2b6905f))
* add full Russian language support; update Readme.md files, and .gitignore update ([#514](https://github.com/siteboon/claudecodeui/issues/514)) ([c7dcba8](https://github.com/siteboon/claudecodeui/commit/c7dcba8d9117e84db8aac7d8a7bf6a3aa683e115))
* new plugin system ([#489](https://github.com/siteboon/claudecodeui/issues/489)) ([8afb46a](https://github.com/siteboon/claudecodeui/commit/8afb46af2e5514c9284030367281793fbb014e4f))

### Bug Fixes

* resolve duplicate key issue when rendering model options ([#520](https://github.com/siteboon/claudecodeui/issues/520)) ([9bceab9](https://github.com/siteboon/claudecodeui/commit/9bceab9e1a6e063b0b4f934ed2d9f854fcc9c6a4))

### Maintenance

* add plugins section in readme ([e581a0e](https://github.com/siteboon/claudecodeui/commit/e581a0e1ccd59fd7ec7306ca76a13e73d7c674c1))

## [1.24.0](https://github.com/siteboon/claudecodeui/compare/v1.23.2...v1.24.0) (2026-03-09)

### New Features

* add full-text search across conversations ([#482](https://github.com/siteboon/claudecodeui/issues/482)) ([3950c0e](https://github.com/siteboon/claudecodeui/commit/3950c0e47f41e93227af31494690818d45c8bc7a))

### Bug Fixes

* **git:** prevent shell injection in git routes ([86c33c1](https://github.com/siteboon/claudecodeui/commit/86c33c1c0cb34176725a38f46960213714fc3e04))
* replace getDatabase with better-sqlite3 db in getGithubTokenById ([#501](https://github.com/siteboon/claudecodeui/issues/501)) ([cb4fd79](https://github.com/siteboon/claudecodeui/commit/cb4fd795c938b1cc86d47f401973bfccdd68fdee))

## [1.23.2](https://github.com/siteboon/claudecodeui/compare/v1.22.1...v1.23.2) (2026-03-06)

### New Features

* add clickable overlay buttons for CLI prompts in Shell terminal ([#480](https://github.com/siteboon/claudecodeui/issues/480)) ([2444209](https://github.com/siteboon/claudecodeui/commit/2444209723701dda2b881cea2501b239e64e51c1)), closes [#427](https://github.com/siteboon/claudecodeui/issues/427)
* add terminal shortcuts panel for mobile ([#411](https://github.com/siteboon/claudecodeui/issues/411)) ([b0a3fdf](https://github.com/siteboon/claudecodeui/commit/b0a3fdf95ffdb961261194d10400267251e42f17))
* implement session rename with SQLite storage ([#413](https://github.com/siteboon/claudecodeui/issues/413)) ([198e3da](https://github.com/siteboon/claudecodeui/commit/198e3da89b353780f53a91888384da9118995e81)), closes [#72](https://github.com/siteboon/claudecodeui/issues/72) [#358](https://github.com/siteboon/claudecodeui/issues/358)

### Bug Fixes

* **chat:** finalize terminal lifecycle to prevent stuck processing/thinking UI ([#483](https://github.com/siteboon/claudecodeui/issues/483)) ([0590c5c](https://github.com/siteboon/claudecodeui/commit/0590c5c178f4791e2b039d525ecca4d220c3dcae))
* **codex-history:** prevent AGENTS.md/internal prompt leakage when reloading Codex sessions ([#488](https://github.com/siteboon/claudecodeui/issues/488)) ([64a96b2](https://github.com/siteboon/claudecodeui/commit/64a96b24f853acb802f700810b302f0f5cf00898))
* preserve pending permission requests across WebSocket reconnections ([#462](https://github.com/siteboon/claudecodeui/issues/462)) ([4ee88f0](https://github.com/siteboon/claudecodeui/commit/4ee88f0eb0c648b54b05f006c6796fb7b09b0fae))
* prevent React 18 batching from losing messages during session sync ([#461](https://github.com/siteboon/claudecodeui/issues/461)) ([688d734](https://github.com/siteboon/claudecodeui/commit/688d73477a50773e43c85addc96212aa6290aea5))
* release it script ([dcea8a3](https://github.com/siteboon/claudecodeui/commit/dcea8a329c7d68437e1e72c8c766cf33c74637e9))

### Styling

* improve UI for processing banner ([#477](https://github.com/siteboon/claudecodeui/issues/477)) ([2320e1d](https://github.com/siteboon/claudecodeui/commit/2320e1d74b59c65b5b7fc4fa8b05fd9208f4898c))

### Maintenance

* remove logging of received WebSocket messages in production ([#487](https://github.com/siteboon/claudecodeui/issues/487)) ([9193feb](https://github.com/siteboon/claudecodeui/commit/9193feb6dc83041f3c365204648a88468bdc001b))

## [1.22.0](https://github.com/siteboon/claudecodeui/compare/v1.21.0...v1.22.0) (2026-03-03)

### New Features

* add community button in the app ([84d4634](https://github.com/siteboon/claudecodeui/commit/84d4634735f9ee13ac1c20faa0e7e31f1b77cae8))
* Advanced file editor and file tree improvements ([#444](https://github.com/siteboon/claudecodeui/issues/444)) ([9768958](https://github.com/siteboon/claudecodeui/commit/97689588aa2e8240ba4373da5f42ab444c772e72))
* update document title based on selected project ([#448](https://github.com/siteboon/claudecodeui/issues/448)) ([9e22f42](https://github.com/siteboon/claudecodeui/commit/9e22f42a3d3a781f448ddac9d133292fe103bb8c))

### Bug Fixes

* **claude:** correct project encoded path ([#451](https://github.com/siteboon/claudecodeui/issues/451)) ([9c0e864](https://github.com/siteboon/claudecodeui/commit/9c0e864532dcc5ce7ee890d3b4db722872db2b54)), closes [#447](https://github.com/siteboon/claudecodeui/issues/447)
* **claude:** move model usage log to result message only ([#454](https://github.com/siteboon/claudecodeui/issues/454)) ([506d431](https://github.com/siteboon/claudecodeui/commit/506d43144b3ec3155c3e589e7e803862c4a8f83a))
* missing translation label ([855e22f](https://github.com/siteboon/claudecodeui/commit/855e22f9176a71daa51de716370af7f19d55bfb4))

### Maintenance

* add Gemini-CLI support to README ([#453](https://github.com/siteboon/claudecodeui/issues/453)) ([503c384](https://github.com/siteboon/claudecodeui/commit/503c3846850fb843781979b0c0e10a24b07e1a4b))

## [1.21.0](https://github.com/siteboon/claudecodeui/compare/v1.20.1...v1.21.0) (2026-02-27)

### New Features

* add copy icon for user messages ([#449](https://github.com/siteboon/claudecodeui/issues/449)) ([b359c51](https://github.com/siteboon/claudecodeui/commit/b359c515277b4266fde2fb9a29b5356949c07c4f))
* Google's gemini-cli integration ([#422](https://github.com/siteboon/claudecodeui/issues/422)) ([a367edd](https://github.com/siteboon/claudecodeui/commit/a367edd51578608b3281373cb4a95169dbf17f89))
* persist active tab across reloads via localStorage ([#414](https://github.com/siteboon/claudecodeui/issues/414)) ([e3b6892](https://github.com/siteboon/claudecodeui/commit/e3b689214f11d549ffe1b3a347476d58f25c5aca)), closes [#387](https://github.com/siteboon/claudecodeui/issues/387)

### Bug Fixes

* add support for Codex in the shell ([#424](https://github.com/siteboon/claudecodeui/issues/424)) ([23801e9](https://github.com/siteboon/claudecodeui/commit/23801e9cc15d2b8d1bfc6e39aee2fae93226d1ad))

### Maintenance

* upgrade @anthropic-ai/claude-agent-sdk to version 0.2.59 and add model usage logging ([#446](https://github.com/siteboon/claudecodeui/issues/446)) ([917c353](https://github.com/siteboon/claudecodeui/commit/917c353115653ee288bf97be01f62fad24123cbc))
* upgrade better-sqlite to latest version to support node 25 ([#445](https://github.com/siteboon/claudecodeui/issues/445)) ([4ab94fc](https://github.com/siteboon/claudecodeui/commit/4ab94fce4257e1e20370fa83fa4c0f6fadbb8a2b))

## [1.20.1](https://github.com/siteboon/claudecodeui/compare/v1.19.1...v1.20.1) (2026-02-23)

### New Features

* implement install mode detection and update commands in version upgrade process ([f986004](https://github.com/siteboon/claudecodeui/commit/f986004319207b068431f9f6adf338a8ce8decfc))
* migrate legacy database to new location and improve last login update handling ([50e097d](https://github.com/siteboon/claudecodeui/commit/50e097d4ac498aa9f1803ef3564843721833dc19))

## [1.19.1](https://github.com/siteboon/claudecodeui/compare/v1.19.0...v1.19.1) (2026-02-23)

### Bug Fixes

* add prepublishOnly script to build before publishing ([82efac4](https://github.com/siteboon/claudecodeui/commit/82efac4704cab11ed8d1a05fe84f41312140b223))

## [1.19.0](https://github.com/siteboon/claudecodeui/compare/v1.18.2...v1.19.0) (2026-02-23)

### New Features

* add HOST environment variable for configurable bind address ([#360](https://github.com/siteboon/claudecodeui/issues/360)) ([cccd915](https://github.com/siteboon/claudecodeui/commit/cccd915c336192216b6e6f68e2b5f3ece0ccf966))
* subagent tool grouping ([#398](https://github.com/siteboon/claudecodeui/issues/398)) ([0207a1f](https://github.com/siteboon/claudecodeui/commit/0207a1f3a3c87f1c6c1aee8213be999b23289386))

### Bug Fixes

* **macos:** fix node-pty posix_spawnp error with postinstall script ([#347](https://github.com/siteboon/claudecodeui/issues/347)) ([38a593c](https://github.com/siteboon/claudecodeui/commit/38a593c97fdb2bb7f051e09e8e99c16035448655)), closes [#284](https://github.com/siteboon/claudecodeui/issues/284)
* slash commands with arguments bypass command execution ([#392](https://github.com/siteboon/claudecodeui/issues/392)) ([597e9c5](https://github.com/siteboon/claudecodeui/commit/597e9c54b76e7c6cd1947299c668c78d24019cab))

### Refactoring

* **releases:** Create a contributing guide and proper release notes using a release-it plugin ([fc369d0](https://github.com/siteboon/claudecodeui/commit/fc369d047e13cba9443fe36c0b6bb2ce3beaf61c))

### Maintenance

* update @anthropic-ai/claude-agent-sdk to version 0.1.77 in package-lock.json ([#410](https://github.com/siteboon/claudecodeui/issues/410)) ([7ccbc8d](https://github.com/siteboon/claudecodeui/commit/7ccbc8d92d440e18c157b656c9ea2635044a64f6))
