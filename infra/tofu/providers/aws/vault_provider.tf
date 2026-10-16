variable "vault_provider_addr" {
  description = "Vault address reachable from where tofu runs; used only by the vault provider. Empty = vault_addr. Auth via VAULT_TOKEN."
  type        = string
  default     = ""
}

variable "plan_role_arn" {
  description = "ARN of the CI plan role to grant EKS read-only access (empty = none)."
  type        = string
  default     = ""
}

variable "skip_final_snapshot" {
  description = "Skip the final RDS snapshot on destroy."
  type        = bool
  default     = false
}

locals {
  vault_provider_addr = var.vault_provider_addr != "" ? var.vault_provider_addr : var.vault_addr
}

resource "aws_eks_access_entry" "plan" {
  count         = var.plan_role_arn != "" ? 1 : 0
  cluster_name  = module.eks.cluster_name
  principal_arn = var.plan_role_arn
}

resource "aws_eks_access_policy_association" "plan" {
  count         = var.plan_role_arn != "" ? 1 : 0
  cluster_name  = module.eks.cluster_name
  principal_arn = var.plan_role_arn
  policy_arn    = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSAdminViewPolicy"

  access_scope {
    type = "cluster"
  }

  depends_on = [aws_eks_access_entry.plan]
}
