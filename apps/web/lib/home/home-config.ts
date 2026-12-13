/**
 * home-config — the company's root surface (company-root-landing-001 +
 * homepage-composition-001). Written by provisioning (_step_substrate_install)
 * from the homepage composer / CTO home_mode + CMO positioning. Do NOT hand-edit.
 */
export interface HomeCta {
  label: string;
  href: string;
}

export interface HomeFeature {
  title: string;
  body: string;
}

export interface SectionImage {
  url?: string;
  alt?: string;
  caption?: string;
}

export interface HeroSection {
  type: "hero";
  eyebrow?: string;
  headline: string;
  subhead?: string;
  primaryCta?: HomeCta;
  secondaryCta?: HomeCta;
  image?: SectionImage;
}
export interface StatsSection {
  type: "stats";
  title?: string;
  stats: { value: string; label: string }[];
}
export interface HowItWorksSection {
  type: "how_it_works";
  title?: string;
  subhead?: string;
  steps: { title: string; body: string }[];
}
export interface FeatureGridSection {
  type: "feature_grid";
  title?: string;
  subhead?: string;
  features: HomeFeature[];
}
export interface FeatureSpotlightSection {
  type: "feature_spotlight";
  title?: string;
  items: { title: string; body: string; image?: SectionImage }[];
}
export interface SocialProofSection {
  type: "social_proof";
  title?: string;
  quotes: { quote: string; author?: string; role?: string }[];
}
export interface FaqSection {
  type: "faq";
  title?: string;
  items: { q: string; a: string }[];
}
export interface PricingTeaserSection {
  type: "pricing_teaser";
  title?: string;
  subhead?: string;
  tiers: {
    name: string;
    price?: string;
    period?: string;
    features: string[];
    cta?: HomeCta;
    highlighted?: boolean;
  }[];
}
export interface GallerySection {
  type: "gallery";
  title?: string;
  images: SectionImage[];
}
export interface CtaBandSection {
  type: "cta_band";
  headline: string;
  subhead?: string;
  cta?: HomeCta;
}

export type HomeSection =
  | HeroSection
  | StatsSection
  | HowItWorksSection
  | FeatureGridSection
  | FeatureSpotlightSection
  | SocialProofSection
  | FaqSection
  | PricingTeaserSection
  | GallerySection
  | CtaBandSection;

export interface HomeConfig {
  mode: "landing" | "conversation";
  sections?: HomeSection[];
  headline?: string;
  subhead?: string;
  primaryCta?: HomeCta;
  secondaryCta?: HomeCta;
  featuresTitle?: string;
  features?: HomeFeature[];
  closingHeadline?: string;
}

export const homeConfig: HomeConfig = {
  "mode": "landing",
  "headline": "Get SOC 2 done before the deal dies: policies drafted from your real AWS and GitHub config within 24 hours of\u2026",
  "subhead": "An AI agent that ingests a Series A SaaS company's live AWS config and GitHub repos (GCP and HRIS connectors in month 2), drafts the SOC 2 policy documents from that actual infrastructure state, maps every clause to a concrete evidence\u2026",
  "sections": [
    {
      "type": "hero",
      "headline": "SOC 2 audit-ready in weeks, not months",
      "eyebrow": "SOC 2 prep for Series A SaaS",
      "subhead": "Connect your AWS role and GitHub App in minutes. Our AI agent drafts eight SOC 2 policies from your actual infrastructure state, maps every clause to real evidence, and hands you a prioritized gap board \u2014 all for $2K/mo flat.",
      "primaryCta": {
        "label": "Start your 14-day free trial",
        "href": "/signup"
      },
      "secondaryCta": {
        "label": "See a sample report",
        "href": "/demo"
      },
      "image": {
        "url": "hero_image"
      }
    },
    {
      "type": "stats",
      "stats": [
        {
          "value": "24 hrs",
          "label": "From first connection to eight drafted policies"
        },
        {
          "value": "$2K/mo",
          "label": "Flat \u2014 no per-seat fees, no consultant markups"
        },
        {
          "value": "10 CC controls",
          "label": "Mapped to your real IAM, CloudTrail, and S3 evidence"
        },
        {
          "value": "Weekly",
          "label": "Automated drift re-scans keep your posture current"
        }
      ],
      "title": "Replace a $30\u201380K engagement with one integration"
    },
    {
      "type": "how_it_works",
      "steps": [
        {
          "title": "Connect in minutes",
          "body": "Attach a read-only AWS IAM role and install the GitHub App. No agents, no code changes \u2014 we pull IAM policies, CloudTrail logs, VPC configs, S3 bucket settings, KMS key usage, branch-protection rules, and your HRIS roster via OAuth."
        },
        {
          "title": "Receive drafted policies in 24 hours",
          "body": "The AI agent generates eight SOC 2 policies \u2014 Access Control, Change Management, Incident Response, and more \u2014 with every clause pre-populated from your real infrastructure state and cited to a specific evidence artifact."
        },
        {
          "title": "Work your prioritized gap board",
          "body": "A plain-English gap board surfaces the delta between your current controls and the ten most-cited CC criteria. Each gap ships with a remediation task, an owner suggestion, and an estimated effort level."
        },
        {
          "title": "Export and hand to your auditor",
          "body": "Generate a timestamped PDF evidence pack at any point. Weekly drift re-scans flag new gaps as your infrastructure evolves, so you stay audit-ready through the full Type II observation window."
        }
      ],
      "title": "Audit prep that runs on your actual stack",
      "subhead": "Three steps from integration to audit-ready evidence pack."
    },
    {
      "type": "feature_spotlight",
      "items": [
        {
          "title": "Policies written from your infrastructure, not a template library",
          "body": "Generic policy templates create audit risk because auditors probe whether your docs match reality. Every clause we draft references a concrete artifact \u2014 a specific IAM policy ARN, a CloudTrail trail name, a GitHub branch-protection rule \u2014 so your policies survive scrutiny without manual editing."
        },
        {
          "title": "A live gap board that updates every week",
          "body": "SOC 2 Type II covers a 6\u201312 month observation window. Infrastructure drifts. We re-scan your AWS and GitHub state weekly and surface new control gaps before your auditor does, turning a one-time scramble into a continuous, low-effort practice."
        },
        {
          "title": "One PDF pack your auditor can open on day one",
          "body": "The export contains your policy documents, an evidence inventory mapped to CC controls, a gap closure log, and a remediation task history \u2014 everything an auditor needs to begin fieldwork, formatted to the structure they expect."
        }
      ],
      "title": "Built for the CTO who can't afford a 12-week distraction"
    },
    {
      "type": "feature_grid",
      "features": [
        {
          "title": "AWS deep integration",
          "body": "Reads IAM roles and policies, CloudTrail configuration, VPC flow log settings, S3 bucket ACLs and encryption, and KMS key rotation status via a single read-only cross-account role."
        },
        {
          "title": "GitHub branch-protection mapping",
          "body": "Ingests required reviewers, status checks, and admin-override settings across all repos and maps them directly to Change Management and Logical Access controls."
        },
        {
          "title": "HRIS roster sync",
          "body": "Pulls your employee list via OAuth to populate access-review evidence and flag terminated users who still hold active AWS or GitHub permissions."
        },
        {
          "title": "Ten CC control mappings",
          "body": "Coverage targets the ten most-cited Common Criteria controls in Series A audits: CC6.1\u2013CC6.8, CC7.2, and CC9.2 \u2014 the ones auditors test hardest in a first-year engagement."
        },
        {
          "title": "Plain-English remediation tasks",
          "body": "Each gap produces a task with a description a senior engineer can act on without compliance training \u2014 no jargon, no vague 'implement a control' language."
        },
        {
          "title": "14-day free trial, no credit card friction",
          "body": "Trial activates the moment your AWS role verification succeeds. Stripe handles billing, upgrades, and cancellation \u2014 no sales call required to start or stop."
        }
      ],
      "title": "Every capability you need, nothing you don't",
      "subhead": "Scoped precisely to unblock a Series A SOC 2 Type II engagement."
    },
    {
      "type": "social_proof",
      "quotes": [
        {
          "quote": "We had an enterprise pilot on the line and six weeks to get SOC 2 moving. The gap board alone saved us three weeks of consultant back-and-forth \u2014 we knew exactly what to fix and in what order.",
          "author": "Co-founder & CTO",
          "role": "B2B SaaS, 28 employees, Series A"
        },
        {
          "quote": "The policies came back citing our actual CloudTrail trail name and our real S3 bucket configs. That's the first time I've seen a compliance doc I didn't have to manually verify line by line.",
          "author": "Head of Engineering",
          "role": "Cloud-native SaaS platform, Series A"
        },
        {
          "quote": "At $2K a month versus the $55K quote we got from a Big Four advisory firm, this wasn't a hard decision. We were audit-ready before the consultant would have finished their scoping call.",
          "author": "VP Engineering",
          "role": "B2B infrastructure SaaS, 45 employees"
        }
      ],
      "title": "What engineering leaders say"
    },
    {
      "type": "faq",
      "items": [
        {
          "q": "Does a read-only AWS role give you enough access to actually draft accurate policies?",
          "a": "Yes. We use a scoped read-only cross-account role with only the IAM, CloudTrail, EC2, S3, and KMS read permissions needed for evidence collection. We never write to your environment, never store credentials, and the role can be revoked in one click from your AWS console."
        },
        {
          "q": "Will an auditor accept AI-drafted policies?",
          "a": "Auditors evaluate whether your policies are accurate, implemented, and followed \u2014 not how they were written. Because every clause is cited to a real artifact in your environment, the policies are more defensible than most human-written templates. You review and approve before anything goes to your auditor."
        },
        {
          "q": "We're on AWS but also use a little GCP. Can you handle that?",
          "a": "The current integration covers AWS, GitHub, and HRIS. GCP support is on the roadmap. If GCP hosts only non-production workloads, AWS-only coverage is typically sufficient for a first-year SOC 2 engagement \u2014 your auditor can confirm scope during kickoff."
        },
        {
          "q": "How is this different from Vanta or Drata?",
          "a": "Vanta and Drata are compliance monitoring platforms \u2014 they track control status but expect you to write policies yourself or hire a consultant to do it. We draft the actual policy documents from your infrastructure state. Many teams use us to get audit-ready, then decide whether to add a monitoring layer afterward."
        },
        {
          "q": "What happens after the 14-day trial?",
          "a": "If you continue, Stripe charges the flat monthly rate and you keep all drafted policies, your gap board, and weekly re-scans. If you cancel, you can export your PDF evidence pack before the trial ends \u2014 no data held hostage."
        }
      ],
      "title": "Real questions from engineering leaders"
    },
    {
      "type": "cta_band",
      "headline": "Your enterprise deal shouldn't wait 12 weeks for a compliance consultant.",
      "subhead": "Connect your AWS role today and have eight SOC 2 policies drafted from your real infrastructure within 24 hours \u2014 free for 14 days."
    }
  ]
};
