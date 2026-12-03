# Third-Party Notices

JHarness original source code (`apps/`, `packaging/`, `tests/`, `docs/`) is licensed under the MIT License (see `LICENSE` in the repository root, or `JHarness-LICENSE.txt` in the Windows portable package).

This repository and its Windows portable distribution also include third-party open-source software components, each governed by its own license terms:

## Incorporated Source Code & Bundled Skills

- **AgentScope Java** (`libs/agent-core`, `libs/agent-harness`, `libs/model-openai`)
  - License: Apache License 2.0
  - License text: `licenses/AgentScope-Apache-2.0.txt` (bundled as `AgentScope-Apache-2.0.txt`)
  - Provenance: `docs/upstream/agentscope-provenance.md`
- **Anthropic Skills** (`frontend-design`, `webapp-testing`, `pdf`, `docx`, `pptx`, `xlsx` under `bundled/plugins/`)
  - License: Apache License 2.0 (retained in each skill's `upstream/LICENSE.txt`)
- **OpenAI Skills** (`skill-creator` under `bundled/plugins/core/`)
  - License: Apache License 2.0 (retained in `upstream/LICENSE.txt`)
- **Superpowers** (`systematic-debugging` under `bundled/plugins/core/`)
  - License: MIT License (retained in `UPSTREAM-LICENSE`)

## Bundled Windows Portable Runtimes

- **Electron & Chromium**
  - Licenses: MIT License (`LICENSE`) and Chromium third-party notices (`LICENSES.chromium.html`) in the package root
- **Java 17 Runtime (jlink image)** (`resources/runtime/`)
  - License: GPL-2.0-only WITH Classpath-exception-2.0 (legal notices under `resources/runtime/legal/`)
- **Python Embeddable Runtime & Document Libraries** (`resources/document-runtime/python/`)
  - Python Software Foundation License and the respective open-source licenses of pinned wheels listed in `packaging/windows/document-runtime.lock.json` (`python-docx`, `python-pptx`, `pypdf`, `pypdfium2`, `reportlab`, `openpyxl`, `PyYAML`, `Pillow`, `lxml`, `et-xmlfile`, `charset-normalizer`, `typing-extensions`)
- **LibreOffice** (`resources/document-runtime/libreoffice/`)
  - License: Mozilla Public License 2.0 (MPL-2.0) and third-party notices in `resources/document-runtime/libreoffice/LICENSE.html`, `license.txt`, and `NOTICE`

## Direct Build Dependencies

Java (Maven) and JavaScript (npm) library dependencies are declared in `pom.xml` (and module POMs) and `package.json`, and remain subject to their respective open-source licenses.
