output "network_id" {
  description = "Network identifier."
  value       = local.network_id
}

output "subnet_ids" {
  description = "Subnet identifiers."
  value       = var.subnet_ids
}

output "cidr" {
  description = "Network CIDR block."
  value       = var.cidr
}
