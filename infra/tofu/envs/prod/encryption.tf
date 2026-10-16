terraform {
  encryption {
    key_provider "aws_kms" "main" {
      kms_key_id = var.kms_key_id
      region     = var.region
      key_spec   = "AES_256"
    }

    method "aes_gcm" "main" {
      keys = key_provider.aws_kms.main
    }

    state {
      method   = method.aes_gcm.main
      enforced = true
    }

    plan {
      method   = method.aes_gcm.main
      enforced = true
    }
  }
}
