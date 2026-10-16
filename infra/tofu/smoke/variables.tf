variable "kubeconfig_path" {
  type    = string
  default = "~/.kube/config"
}

variable "ingress_hostname" {
  type    = string
  default = "magnet.localtest.me"
}

variable "vault_addr" {
  type    = string
  default = "http://vault.vault.svc:8200"
}
