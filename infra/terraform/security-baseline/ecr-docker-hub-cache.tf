# ════════════════════════════════════════════════════════════════════════════
# ECR pull-through cache of Docker Hub, for the base images of CI image builds.
#
# WHY: every image build pulled its base images (library/node, library/golang,
# oven/bun, moby/buildkit) from Docker Hub with the shared CI account. On
# 2026-12-10/11 that account ran out of pulls: about 12 of 40 dev deploys
# failed or needed reruns on `429 Too Many Requests` from registry-1.docker.io.
# Through this rule ECR asks Docker Hub for a tag at most once every 24 h, and
# every build in between reads ECR.
#
# WHO USES IT: the Dockerfiles name every base image
# `${DOCKER_HUB}/<repository>:<tag>` (default docker.io, so local and self-host
# builds do not change). .github/actions/docker-hub-cache logs the build jobs of
# deploy-dev.yml and build-staging.yml in to this registry and sets
# DOCKER_HUB=<account>.dkr.ecr.eu-central-1.amazonaws.com/docker-hub. The role
# it assumes gets its pull permission in iam-gha-ecs-deploy.tf
# (`docker-hub-cache-pull`).
#
# REGION: eu-central-1, the home region of dev, staging and prod since the
# 2026-12-03 Frankfurt move.
#
# CREDENTIAL: ECR signs in to Docker Hub with the Secrets Manager secret
# `ecr-pullthroughcache/docker-hub` (JSON keys `username`, `accessToken`). ECR
# requires the name prefix, the same region, and the default
# aws/secretsmanager key. This root reads only the secret's ARN: the drift role
# denies secretsmanager:GetSecretValue (iam-gha-tf-plan.tf), so no secret value
# may enter this root's plan or state. Create the secret BEFORE the first apply
# that contains this file, or the data source below fails the whole plan:
# .agents/skills/dotenvx-secrets/references/docker-hub-pull-cache.md.
# ════════════════════════════════════════════════════════════════════════════

locals {
  docker_hub_cache_region = "eu-central-1"
  docker_hub_cache_prefix = "docker-hub"
}

data "aws_secretsmanager_secret" "docker_hub_cache" {
  provider = aws.euc1
  name     = "ecr-pullthroughcache/docker-hub"
}

resource "aws_ecr_pull_through_cache_rule" "docker_hub" {
  provider = aws.euc1

  ecr_repository_prefix = local.docker_hub_cache_prefix
  upstream_registry_url = "registry-1.docker.io"
  credential_arn        = data.aws_secretsmanager_secret.docker_hub_cache.arn
}

# Settings of every repository the rule creates on a first pull
# (docker-hub/library/node, docker-hub/oven/bun, ...).
resource "aws_ecr_repository_creation_template" "docker_hub" {
  provider = aws.euc1

  prefix      = local.docker_hub_cache_prefix
  description = "Repositories of the Docker Hub pull-through cache (CI base images)"
  applied_for = ["PULL_THROUGH_CACHE"]

  # The cache moves a tag when Docker Hub moves it.
  image_tag_mutability = "MUTABLE"

  # No resource tags and no KMS key: either one needs a custom repository
  # creation role, and without it ECR fails to create the repository.
  encryption_configuration {
    encryption_type = "AES256"
  }

  # A repository holds the current image of each tag CI uses. When Docker Hub
  # moves a tag, the old image becomes untagged. It expires when it is 14 days
  # past the time ECR cached it: at once if it was cached earlier than that. A
  # platform image that a tagged image index references cannot expire before
  # that index, so a cached multi-arch image stays whole.
  lifecycle_policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Expire an untagged image 14 days after ECR cached it"
        selection = {
          tagStatus   = "untagged"
          countType   = "sinceImagePushed"
          countUnit   = "days"
          countNumber = 14
        }
        action = {
          type = "expire"
        }
      },
    ]
  })
}
