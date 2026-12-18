SHELL := /bin/bash
export PATH := $(HOME)/.local/bin:$(PATH)
.DEFAULT_GOAL := help

TOFU ?= tofu
TF_DIR := infra/terraform
ANSIBLE_DIR := infra/ansible
ENV ?= prod
VAULT_FILE := $(ANSIBLE_DIR)/inventory/prod/group_vars/all/vault.yml
UAT_VAULT_FILE := $(ANSIBLE_DIR)/inventory/uat/group_vars/all/vault.yml
VAULT_PASS_FILE ?= $(ANSIBLE_DIR)/.vault_pass
TAG ?= main
FROM_DAILY ?=
SVC ?=
TAIL ?= 100
PRUNE_ACT ?= 0

VAULT_ARG := $(if $(wildcard $(VAULT_PASS_FILE)),--vault-password-file .vault_pass,--ask-vault-pass)

.PHONY: help tf-init tf-validate tf-plan tf-apply tf-tunnel-creds \
        ansible-deps vault-set vault-check vault-encrypt vault-edit \
        bootstrap deploy config-sync rollback r2-sync r2-list-daily \
        uat-up uat-seed-r2 uat uat-fast uat-logs uat-ssh uat-prune uat-rollback \
        uat-clean uat-down uat-status uat-hook-install

help: ## Show available OpenTofu, Ansible, and R2 operations
	@awk 'BEGIN {FS = ":.*##"; printf "\nHeimdall Infrastructure & Deployment Targets:\n\n"} /^[a-zA-Z0-9_-]+:.*?##/ { printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2 } END {printf "\n"}' $(MAKEFILE_LIST)

# -----------------------------------------------------------------------------
# OpenTofu (Cloudflare Tunnel, DNS, Cache/WAF Rulesets & R2 60d Lifecycle)
# -----------------------------------------------------------------------------
tf-init: ## Initialize OpenTofu against private Cloudflare R2 backend (backend.local.hcl)
	@test -f $(TF_DIR)/backend.local.hcl || (echo "Error: Copy $(TF_DIR)/backend.hcl.example -> $(TF_DIR)/backend.local.hcl first." >&2 && exit 1)
	$(TOFU) -chdir=$(TF_DIR) init -backend-config=backend.local.hcl

tf-validate: ## Format-check and offline-validate OpenTofu Cloudflare configuration
	$(TOFU) -chdir=$(TF_DIR) fmt -check
	TF_VAR_state_passphrase="ci-syntax-validation-dummy-passphrase" $(TOFU) -chdir=$(TF_DIR) init -backend=false
	TF_VAR_state_passphrase="ci-syntax-validation-dummy-passphrase" $(TOFU) -chdir=$(TF_DIR) validate

tf-plan: ## Preview Cloudflare Edge & R2 changes against encrypted R2 tfstate
	$(TOFU) -chdir=$(TF_DIR) plan

tf-apply: ## Apply Cloudflare Tunnel, DNS, Edge Rulesets & R2 lifecycle changes
	$(TOFU) -chdir=$(TF_DIR) apply

tf-tunnel-creds: ## Print synthesized cloudflared credentials.json for vault.yml
	@$(TOFU) -chdir=$(TF_DIR) output -raw tunnel_credentials_json && echo ""

# -----------------------------------------------------------------------------
# Ansible & Vault (Zero-.env 4 GB VPS Bootstrap, Rollout & Auto-Rollback)
# -----------------------------------------------------------------------------
ansible-deps: ## Install required Ansible Galaxy collections
	ansible-galaxy collection install -r $(ANSIBLE_DIR)/requirements.yml

vault-set: ## Encrypt/update ONE variable in vault.yml (usage: make vault-set NAME=vault_ghcr_read_token)
	@test -n "$(NAME)" || (echo "Error: Pass NAME=<vault_var>, e.g. make vault-set NAME=vault_ghcr_read_token" >&2 && exit 1)
	python3 $(ANSIBLE_DIR)/scripts/vault-set.py --name "$(NAME)"

vault-check: ## Audit prod and uat vault.yml ASTs for AES-256 !vault encryption
	python3 $(ANSIBLE_DIR)/scripts/verify-vault-encrypted.py $(VAULT_FILE)
	python3 $(ANSIBLE_DIR)/scripts/verify-vault-encrypted.py $(UAT_VAULT_FILE)

vault-encrypt: ## Encrypt inventory/$(ENV) vault.yml with AES-256 Ansible Vault
	cd $(ANSIBLE_DIR) && ansible-vault encrypt inventory/$(ENV)/group_vars/all/vault.yml $(VAULT_ARG)

vault-edit: ## Decrypt and edit inventory/$(ENV) vault.yml in $EDITOR
	cd $(ANSIBLE_DIR) && ansible-vault edit inventory/$(ENV)/group_vars/all/vault.yml $(VAULT_ARG)

bootstrap: ## Full initial 4 GB VPS convergence (swap, ufw, SSH, Docker, CLIProxyAPI, R2 hydrate, ONNX, Compose, timer)
	cd $(ANSIBLE_DIR) && ansible-playbook playbooks/site.yml $(VAULT_ARG) -e "release_tag=$(TAG)"

deploy: ## Fast release rollout (<20s): R2 SQLite checkpoint + GHCR pull + container swap + 3-point health gate
	cd $(ANSIBLE_DIR) && ansible-playbook playbooks/deploy.yml $(VAULT_ARG) -e "release_tag=$(TAG)"

config-sync: ## Push updated ENV=prod|uat vars.yml + vault.yml into /opt/heimdall/data/system/* (overwrites global_config.json)
	cd $(ANSIBLE_DIR) && ansible-playbook -i inventory/$(ENV)/hosts.yml playbooks/deploy.yml --tags config $(VAULT_ARG) -e "force_render_global_config=true"

rollback: ## Roll back ENV=prod|uat to TAG=sha-XXXXXXX (optional FROM_DAILY=YYYY-MM-DD R2 state backup)
	@test "$(TAG)" != "main" || (echo "Error: Pass an explicit release SHA tag, e.g. make rollback TAG=sha-404eb11" >&2 && exit 1)
	cd $(ANSIBLE_DIR) && ansible-playbook -i inventory/$(ENV)/hosts.yml playbooks/rollback.yml $(VAULT_ARG) -e "rollback_tag=$(TAG)" -e "restore_from_daily=$(FROM_DAILY)"

# -----------------------------------------------------------------------------
# Local R2 Multi-Tenant State Helpers
# -----------------------------------------------------------------------------
r2-sync: ## Snapshot local multi-tenant SQLite WAL DBs & state to r2:heimdall/live/ + backups/daily/
	./scripts/ops/sync-state-to-r2.sh --daily

r2-list-daily: ## List dated daily state backups stored in r2:heimdall/backups/daily/
	./scripts/ops/hydrate-state-from-r2.sh --list-daily

# -----------------------------------------------------------------------------
# Local UAT Box (Lima Ubuntu 26.04 vz) & nektos/act CI/CD Parity
# -----------------------------------------------------------------------------
uat-up: ## Start local :5050 OCI registry + Lima UAT VM (deploy@127.0.0.1:2222) and .act.secrets
	./infra/uat/uat-ctl.sh up

uat-seed-r2: ## Clone r2:heimdall/live/ state & media into isolated r2:heimdall/uat/
	./infra/uat/uat-ctl.sh seed-r2 --yes

uat: ## Run full local GitHub Actions workflow via act (auto-starts UAT box & seeds R2 on first run)
	./infra/uat/uat-ctl.sh act

uat-fast: ## Build/push changed :5050 images in parallel + OpenTofu + fast UAT deploy.yml
	./infra/uat/uat-ctl.sh fast

uat-logs: ## Stream UAT container logs (optional SVC=heimdall|enrichment-worker|cloudflared TAIL=100)
	SVC="$(SVC)" TAIL="$(TAIL)" ./infra/uat/uat-ctl.sh logs

uat-ssh: ## Open interactive SSH session to the Lima UAT VM (deploy@127.0.0.1:2222)
	./infra/uat/uat-ctl.sh ssh

uat-prune: ## Prune stale VM/registry images & run registry GC (PRUNE_ACT=1 cleans act caches)
	PRUNE_ACT="$(PRUNE_ACT)" ./infra/uat/uat-ctl.sh prune

uat-rollback: ## Roll back UAT containers to TAG=<tag> (optional FROM_DAILY=YYYY-MM-DD)
	@test -n "$(TAG)" -a "$(TAG)" != "main" || (echo "Error: Pass an explicit UAT tag, e.g. make uat-rollback TAG=uat-ctx-abc123" >&2 && exit 1)
	TAG="$(TAG)" FROM_DAILY="$(FROM_DAILY)" ./infra/uat/uat-ctl.sh rollback

uat-clean: ## Delete & recreate virgin Lima UAT VM, then run full make uat convergence
	./infra/uat/uat-ctl.sh reset
	./infra/uat/uat-ctl.sh act

uat-down: ## Stop Lima UAT VM and local OCI registry container
	./infra/uat/uat-ctl.sh down

uat-status: ## Show UAT VM, local registry container, and endpoint HTTP status codes
	./infra/uat/uat-ctl.sh status

uat-hook-install: ## Install .git/hooks/pre-push hook that runs 'make uat' when pushing to main
	@install -m 0755 scripts/git-hooks/pre-push .git/hooks/pre-push
	@echo "Installed .git/hooks/pre-push (runs 'make uat' on push to main). Remove anytime with: rm -f .git/hooks/pre-push"
