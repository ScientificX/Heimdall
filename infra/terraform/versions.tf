terraform {
  required_version = ">= 1.10.0"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }

  # Remote state stored in private Cloudflare R2 bucket `heimdall`
  # Configured via `tofu init -backend-config=backend.local.hcl`
  backend "s3" {}

  # Built-in OpenTofu client-side state & plan encryption (ciphertext before touching R2)
  encryption {
    key_provider "pbkdf2" "state_key" {
      passphrase    = var.state_passphrase
      key_length    = 32
      iterations    = 600000
      hash_function = "sha512"
    }

    method "aes_gcm" "state_aes" {
      keys = key_provider.pbkdf2.state_key
    }

    state {
      method   = method.aes_gcm.state_aes
      enforced = true
    }

    plan {
      method   = method.aes_gcm.state_aes
      enforced = true
    }
  }
}

provider "cloudflare" {
  api_token = var.cloudflare_api_token != "" ? var.cloudflare_api_token : null
}

provider "cloudflare" {
  alias     = "r2"
  api_token = var.cloudflare_r2_api_token != "" ? var.cloudflare_r2_api_token : (var.cloudflare_api_token != "" ? var.cloudflare_api_token : null)
}
