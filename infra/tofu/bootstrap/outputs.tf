output "state_bucket" {
  value = aws_s3_bucket.state.id
}

output "kms_key_aliases" {
  value = { for k, v in aws_kms_alias.state : k => v.name }
}

output "plan_role_arns" {
  value = { for k, v in aws_iam_role.plan : k => v.arn }
}

output "apply_role_arns" {
  value = { for k, v in aws_iam_role.apply : k => v.arn }
}
