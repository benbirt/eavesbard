# The "Eavesbard usage" dashboard, its insights and layout, built from
# insights.json (//posthog:insights) by the module in benbirt/posthog.
# rules_tofu supplies that module from @posthog//dashboard, so `tofu init`
# fetches nothing from git.
#
# The moved blocks carry the existing resources into module.usage without
# changing anything in PostHog. Delete them once this has been applied.

locals {
  insights = jsondecode(file("${path.module}/insights.json"))
}

module "usage" {
  source = "git::https://github.com/benbirt/posthog.git//dashboard"

  name        = "Eavesbard usage"
  description = "How Eavesbard is used. Managed in github.com/benbirt/eavesbard (posthog/): change it there, not here."
  insights    = local.insights
}

moved {
  from = posthog_dashboard.usage
  to   = module.usage.posthog_dashboard.this
}

moved {
  from = posthog_insight.usage
  to   = module.usage.posthog_insight.this
}

moved {
  from = posthog_dashboard_layout.usage
  to   = module.usage.posthog_dashboard_layout.this
}
