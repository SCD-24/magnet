output "kubeconfig" {
  description = "Kubeconfig of the cluster the add-ons were installed into."
  value       = var.kubeconfig
  sensitive   = true
}
