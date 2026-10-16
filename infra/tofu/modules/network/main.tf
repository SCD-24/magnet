# Cloud-agnostic network contract. Cloud network resources live in providers/<p>;
# this module only normalises what they hand back.
locals {
  network_id = var.network_id != "" ? var.network_id : var.name
}
