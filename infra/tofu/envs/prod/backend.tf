terraform {
  required_version = ">= 1.10.0"

  # bucket/key/region are supplied via: tofu init -backend-config=backend.hcl
  backend "s3" {
    use_lockfile = true
  }
}
