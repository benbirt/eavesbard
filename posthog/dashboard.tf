# The "Eavesbard usage" dashboard, its insights and layout, built from
# insights.json (//posthog:insights) by the module in benbirt/posthog.
# rules_tofu supplies that module from @posthog//dashboard, so `tofu init`
# fetches nothing from git.

module "usage" {
  source = "git::https://github.com/benbirt/posthog.git//dashboard"

  name        = "Eavesbard usage"
  description = "How Eavesbard is used. Managed in github.com/benbirt/eavesbard (posthog/): change it there, not here."
  insights    = jsondecode(file("${path.module}/insights.json"))
}
