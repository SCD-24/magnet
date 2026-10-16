provider "aws" {
  region = var.region
}

# Run once with local state, then migrate. Creates the remote state bucket,
# per-env KMS keys and GitHub OIDC trust.

resource "aws_s3_bucket" "state" {
  bucket = var.state_bucket_name
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_kms_key" "state" {
  for_each            = var.environments
  description         = "magnet ${each.key} state and plan encryption"
  enable_key_rotation = true
}

resource "aws_kms_alias" "state" {
  for_each      = var.environments
  name          = "alias/magnet-${each.key}-state"
  target_key_id = aws_kms_key.state[each.key].key_id
}

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

data "aws_iam_policy_document" "plan_trust" {
  for_each = var.environments

  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${var.github_repo}:pull_request"]
    }
  }
}

data "aws_iam_policy_document" "apply_trust" {
  for_each = var.environments

  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${var.github_repo}:environment:${each.key}"]
    }
  }
}

resource "aws_iam_role" "plan" {
  for_each           = var.environments
  name               = "magnet-${each.key}-plan"
  assume_role_policy = data.aws_iam_policy_document.plan_trust[each.key].json
}

resource "aws_iam_role" "apply" {
  for_each           = var.environments
  name               = "magnet-${each.key}-apply"
  assume_role_policy = data.aws_iam_policy_document.apply_trust[each.key].json
}

resource "aws_iam_role_policy_attachment" "plan_readonly" {
  for_each   = var.environments
  role       = aws_iam_role.plan[each.key].name
  policy_arn = "arn:aws:iam::aws:policy/ReadOnlyAccess"
}

# Plan needs only the lock object and state read plus KMS use; no resource writes.
data "aws_iam_policy_document" "plan_state" {
  for_each = var.environments

  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.state.arn}/magnet/${each.key}/*.tflock"]
  }

  statement {
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.state[each.key].arn]
  }
}

resource "aws_iam_role_policy" "plan_state" {
  for_each = var.environments
  name     = "state-lock"
  role     = aws_iam_role.plan[each.key].id
  policy   = data.aws_iam_policy_document.plan_state[each.key].json
}

# Apply is gated by the trust policy (main branch / GitHub environment).
resource "aws_iam_role_policy_attachment" "apply_admin" {
  for_each   = var.environments
  role       = aws_iam_role.apply[each.key].name
  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"
}
