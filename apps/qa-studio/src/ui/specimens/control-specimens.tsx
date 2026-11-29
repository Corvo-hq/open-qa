"use client";

import { useState } from "react";
import { ArrowUp, Check, Ellipsis, PanelRight, Plus, Timer, X } from "lucide-react";

import { InlineError } from "../kit/inline-error";
import { RadioCard, RadioCardGroup } from "../kit/radio-card";
import { SavedNote, useSavedFlash } from "../kit/saved-note";
import { Tag } from "../kit/tag";
import { Button } from "../components/button";
import { Checkbox } from "../components/checkbox";
import { IconButton } from "../components/icon-button";
import { Input, Textarea } from "../components/input";
import { RadioGroup, RadioGroupItem } from "../components/radio-group";
import { SegmentedControl, SegmentedControlItem } from "../components/segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/select";
import { Switch } from "../components/switch";
import { formatNumber } from "../lib/format-time";

import { Specimen, SpecimenGroup, SpecimenRow } from "./specimen";

const VARIANTS = [
  {
    variant: "primary",
    label: "Review PR #482",
    hover: "bg-[color-mix(in_srgb,var(--accent)_88%,var(--canvas))]",
  },
  { variant: "secondary", label: "Send test", hover: "bg-surface-3" },
  { variant: "ghost", label: "Discard", hover: "bg-surface-2" },
  {
    variant: "danger",
    label: "Delete workspace",
    hover: "bg-[color-mix(in_srgb,var(--danger)_88%,var(--canvas))]",
  },
  {
    variant: "danger-quiet",
    label: "Delete workspace",
    hover: "bg-surface-2",
  },
] as const;

const FOCUS = "outline-focus outline-2 outline-offset-2 outline-solid";

const INSTRUCTIONS_MAX = 8192;

const SHORT_INSTRUCTIONS =
  "Answer in English. Prefer small, reversible fixes. Never touch the payments ledger tables.";

const PRESETS = [
  {
    value: "investigate",
    title: "Investigate only",
    description: "Sample app can branch and commit in its sandbox. It can't push.",
  },
  {
    value: "draft",
    title: "Draft fixes",
    description: "Sample app pushes branches and opens draft PRs and issues.",
    tag: "Default",
  },
  {
    value: "custom",
    title: "Custom",
    description: undefined,
  },
];

function InstructionsCount({ length }: Readonly<{ length: number }>) {
  const over = length - INSTRUCTIONS_MAX;
  return (
    <div className="flex flex-col gap-1">
      <span
        className={
          over > 0 ? "text-small text-danger tabular-nums" : "text-small text-fg-3 tabular-nums"
        }
      >
        {formatNumber(length)} / {formatNumber(INSTRUCTIONS_MAX)}
      </span>
      {over > 0 && <InlineError>{formatNumber(over)} characters over the limit.</InlineError>}
    </div>
  );
}

export function ControlSpecimens() {
  const [push, setPush] = useState(true);
  const [saved, flashSaved] = useSavedFlash();
  const [repos, setRepos] = useState(["checkout-api"]);
  const [details, setDetails] = useState(true);
  const [preset, setPreset] = useState("draft");
  const [role, setRole] = useState("viewer");
  const [lane, setLane] = useState("script");
  return (
    <>
      <SpecimenGroup
        title="Button"
        note="Primary once per view. Solid danger only confirms a destructive action. Disabled stays focusable and says why."
      >
        {VARIANTS.map(({ variant, label, hover }) => (
          <SpecimenRow key={variant}>
            <Specimen caption={variant}>
              <Button variant={variant}>{label}</Button>
            </Specimen>
            <Specimen caption="hover">
              <Button variant={variant} className={hover}>
                {label}
              </Button>
            </Specimen>
            <Specimen caption="focus">
              <Button variant={variant} className={FOCUS}>
                {label}
              </Button>
            </Specimen>
            <Specimen caption="disabled, with a reason">
              <Button variant={variant} disabledReason="Only workspace admins can do this.">
                {label}
              </Button>
            </Specimen>
          </SpecimenRow>
        ))}
        <SpecimenRow>
          <Specimen caption="sm 28, md 32 and lg 40">
            <Button variant="secondary" size="sm">
              Retry
            </Button>
            <Button variant="secondary">Send test</Button>
            <Button variant="secondary" size="lg">
              Send test
            </Button>
          </Specimen>
          <Specimen caption="with an icon">
            <Button variant="secondary" size="sm">
              <Plus aria-hidden="true" className="size-4" />
              Add MCP server
            </Button>
          </Specimen>
          <Specimen caption="busy: a label, never a spinner">
            <Button variant="secondary" aria-disabled="true" aria-busy="true">
              Stopping…
            </Button>
          </Specimen>
          <Specimen caption="Disabled, still focusable">
            <Button disabledReason="Pick at least one service">Check streaming</Button>
          </Specimen>
        </SpecimenRow>
      </SpecimenGroup>

      <SpecimenGroup title="Icon button" note="Always an accessible name and a tooltip.">
        <SpecimenRow>
          <Specimen caption="ghost 32">
            <IconButton label="More actions">
              <Ellipsis />
            </IconButton>
          </Specimen>
          <Specimen caption="ghost 28">
            <IconButton label="Close" size="sm">
              <X />
            </IconButton>
          </Specimen>
          <Specimen caption="with a shortcut">
            <IconButton label="Clear" tooltip={"Clear (E)"} aria-keyshortcuts="E">
              <Check />
            </IconButton>
            <IconButton label="Snooze" tooltip={"Snooze (H)"} aria-keyshortcuts="H">
              <Timer />
            </IconButton>
          </Specimen>
          <Specimen caption="secondary">
            <IconButton label="More actions" variant="secondary">
              <Ellipsis />
            </IconButton>
          </Specimen>
          <Specimen caption="primary">
            <IconButton label="Send" variant="primary">
              <ArrowUp />
            </IconButton>
          </Specimen>
          <Specimen caption="pressed">
            <IconButton
              label="Details"
              aria-pressed={details}
              onClick={() => setDetails((on) => !on)}
            >
              <PanelRight />
            </IconButton>
          </Specimen>
          <Specimen caption="disabled">
            <IconButton
              label="Send"
              tooltip="Type a message first"
              variant="primary"
              aria-disabled="true"
            >
              <ArrowUp />
            </IconButton>
          </Specimen>
        </SpecimenRow>
      </SpecimenGroup>

      <SpecimenGroup
        title="Text field, select, textarea"
        note="Label above, hint or inline error below. 32 tall on desktop, 44 with 16 px text below 768 px."
      >
        <div className="grid max-w-180 gap-x-8 gap-y-5 md:grid-cols-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-body font-medium">Name</span>
            <Input defaultValue="Northwind" />
          </label>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="design-url" className="text-body font-medium">
              URL
            </label>
            <Input
              id="design-url"
              prefix="example.test/"
              aria-invalid="true"
              defaultValue="northwind"
              aria-describedby="design-url-error"
            />
            <InlineError id="design-url-error">That URL is taken.</InlineError>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-body font-medium" id="design-zone-label">
              Time zone
            </span>
            <Select defaultValue="Asia/Taipei">
              <SelectTrigger aria-labelledby="design-zone-label">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="Asia/Taipei">Asia/Taipei (detected)</SelectItem>
                <SelectItem value="UTC">UTC</SelectItem>
                <SelectItem value="Europe/London" disabled>
                  Europe/London
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
          <label className="flex flex-col gap-1.5">
            <span className="text-body font-medium">Workspace URL</span>
            <Input readOnly defaultValue="example.test/northwind" />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-body font-medium">Project</span>
            <Input disabled defaultValue="northwind-prod" />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-body font-medium">Name, empty</span>
            <Input placeholder="docs-search" />
          </label>
          <label className="flex flex-col gap-1.5 md:col-span-2">
            <span className="text-body font-medium">Instructions</span>
            <Textarea defaultValue={SHORT_INSTRUCTIONS} />
            <InstructionsCount length={1240} />
          </label>
          <div className="flex flex-col gap-1.5 md:col-span-2">
            <span className="text-body font-medium">Instructions, too long</span>
            <InstructionsCount length={8500} />
          </div>
        </div>
      </SpecimenGroup>

      <SpecimenGroup
        title="Switch and checkbox"
        note="A switch saves by itself and says Saved for 2 s. Checkbox rows are 32 tall; below 768 px every box, dot and switch has a 44 px target."
      >
        <SpecimenRow>
          <Specimen caption="on, saves by itself">
            <label className="text-body flex min-h-8 items-center gap-2">
              <Switch
                checked={push}
                onCheckedChange={(next) => {
                  setPush(next);
                  flashSaved();
                }}
              />
              Push
            </label>
            <SavedNote shown={saved} />
          </Specimen>
          <Specimen caption="off, disabled">
            <div role="group" aria-disabled="true">
              <label className="text-body text-fg-disabled flex min-h-8 items-center gap-2">
                <Switch disabled />
                Merge PRs
              </label>
            </div>
          </Specimen>
          <Specimen caption="on, held for an editor: focusable, says why">
            <label className="text-body flex min-h-8 items-center gap-2">
              <Switch checked disabledReason="Admins only" />
              Push
            </label>
          </Specimen>
          <Specimen caption="checkbox" className="flex-col items-start">
            <div className="flex flex-col">
              {["web-frontend", "checkout-api"].map((repo) => (
                <label key={repo} className="text-body flex min-h-8 items-center gap-2">
                  <Checkbox
                    checked={repos.includes(repo)}
                    onCheckedChange={(state) =>
                      setRepos((all) =>
                        state === true ? [...all, repo] : all.filter((name) => name !== repo)
                      )
                    }
                  />
                  {repo}
                </label>
              ))}
              <div role="group" aria-disabled="true">
                <label className="text-body text-fg-disabled flex min-h-8 items-center gap-2">
                  <Checkbox disabled />
                  auth-service
                </label>
              </div>
            </div>
          </Specimen>
        </SpecimenRow>
      </SpecimenGroup>

      <SpecimenGroup
        title="Radio group and radio card"
        note="The chosen card is --surface-3 with a 1 px --fg-3 border and a filled dot."
      >
        <RadioGroup value={role} onValueChange={setRole} aria-label="Role" className="gap-0">
          {["Viewer", "Editor", "Admin"].map((name) => (
            <label key={name} className="text-body flex min-h-8 items-center gap-2">
              <RadioGroupItem value={name.toLowerCase()} />
              {name}
            </label>
          ))}
        </RadioGroup>
        <RadioCardGroup
          value={preset}
          onValueChange={setPreset}
          aria-label="Permissions"
          className="max-w-180"
        >
          {PRESETS.map(({ value, title, description, tag }) => (
            <RadioCard
              key={value}
              value={value}
              title={title}
              description={description}
              tag={tag && <Tag>{tag}</Tag>}
            />
          ))}
        </RadioCardGroup>
        <RadioCardGroup
          value="draft"
          aria-label="Permissions, held for an editor"
          className="max-w-180"
        >
          {PRESETS.map(({ value, title, description, tag }) => (
            <RadioCard
              key={value}
              value={value}
              title={title}
              description={description}
              tag={tag && <Tag>{tag}</Tag>}
              disabledReason="Admins only"
            />
          ))}
        </RadioCardGroup>
      </SpecimenGroup>

      <SpecimenGroup
        title="Segmented control"
        note="Two or three choices, 32 tall. The chosen one has a check and a 1 px --fg-3 border. Below 768 px it fills the column, 44 to a thumb, and a long label wraps."
      >
        <SegmentedControl
          value={lane}
          onValueChange={setLane}
          aria-label="How to set up Google Cloud"
          className="self-start"
        >
          <SegmentedControlItem value="script">Run one script in Cloud Shell</SegmentedControlItem>
          <SegmentedControlItem value="console">Use the Console</SegmentedControlItem>
        </SegmentedControl>
      </SpecimenGroup>
    </>
  );
}
