PYTHON ?= .venv/bin/python
PYTHON_BOOTSTRAP ?= python3.12
FRONTEND_TOOLS ?= frontend

.PHONY: setup check build acceptance
setup:
	$(PYTHON_BOOTSTRAP) -m venv .venv
	$(PYTHON) -m pip install -r requirements.lock
	npm ci --prefix frontend --ignore-scripts

check:
	npm run check --prefix $(FRONTEND_TOOLS)
	GRAPHSTEAD_FRONTEND_TOOLS=$(abspath $(FRONTEND_TOOLS)) node scripts/check-boundaries.mjs
	GRAPHSTEAD_FRONTEND_TOOLS=$(abspath $(FRONTEND_TOOLS)) node --test tests/client-boundaries.mjs tests/note-navigation.mjs tests/page-tree.mjs tests/boundary-enforcement.mjs tests/i18n.mjs
	node tests/markdown_roundtrip.mjs
	node --test tests/block-session.mjs
	$(PYTHON) -m unittest discover -s tests -p 'test_*.py' -v
	$(PYTHON) -m compileall -q -x '/\._' app scripts tests
	git diff --check

build:
	npm run build --prefix $(FRONTEND_TOOLS)
	docker build -t graphstead-local:check .

acceptance:
	$(PYTHON) scripts/acceptance.py
