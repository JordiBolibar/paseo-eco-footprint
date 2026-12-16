import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View, type PressableStateCallbackType, type TextStyle } from "react-native";
import type { FootprintPeriod, PeriodKind } from "./data";
import { foldModels, modelSwatch, useFootprintReport, type FootprintReport } from "./data";
import { Legend, PERIOD_OPTIONS, PeriodBars, Segmented, SwatchDot } from "./charts";
import {
  CURRENT_LABEL,
  formatAgo,
  formatApprox,
  formatCo2e,
  formatEnergy,
  formatPercent,
  formatPeriodLong,
  formatTokens,
  modelLabel,
} from "./format";
import { FONT, Headline, ModelList } from "./summary";

type HoverState = PressableStateCallbackType & { hovered?: boolean };

const MAX_CONTENT_WIDTH = 880;
// History depth on the screen: longer than the popover's window.
const SCREEN_PERIODS: Record<PeriodKind, number> = { daily: 30, weekly: 12, monthly: 12 };

function Card({
  theme,
  title,
  trailing,
  children,
}: {
  theme: PluginTheme;
  title: string;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  return (
    <View
      style={{
        gap: 12,
        padding: 16,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          style={{
            flex: 1,
            fontSize: FONT.title,
            fontWeight: "600",
            color: theme.colors.foreground,
          }}
        >
          {title}
        </Text>
        {trailing}
      </View>
      {children}
    </View>
  );
}

function Stat({
  theme,
  label,
  value,
  detail,
}: {
  theme: PluginTheme;
  label: string;
  value: string;
  detail?: string;
}) {
  return (
    <View style={{ flexGrow: 1, flexBasis: 120, gap: 2 }}>
      <Text style={{ fontSize: FONT.caption, color: theme.colors.foregroundMuted }}>{label}</Text>
      <Text
        style={{
          fontSize: 18,
          fontWeight: "600",
          color: theme.colors.foreground,
          fontVariant: ["tabular-nums"],
        }}
      >
        {value}
      </Text>
      {detail ? (
        <Text style={{ fontSize: FONT.caption, color: theme.colors.foregroundMuted }}>
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

/** The period's headline numbers: CO2e with its embodied share, energy, output tokens, models. */
function Stats({ theme, period }: { theme: PluginTheme; period: FootprintPeriod }) {
  const { impacts } = period;
  const embodiedShare =
    impacts.gwpGco2eq > 0 ? formatPercent(impacts.gwpEmbodiedGco2eq / impacts.gwpGco2eq) : "0%";
  const estimated = period.models.filter((model) => model.estimated).length;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", rowGap: 12, columnGap: 16 }}>
      <Stat
        theme={theme}
        label="CO2e"
        value={formatCo2e(impacts.gwpGco2eq)}
        detail={`${embodiedShare} embodied, from making the hardware`}
      />
      <Stat
        theme={theme}
        label="Energy"
        value={formatEnergy(impacts.energyWh)}
        detail="usage only, running the servers"
      />
      <Stat
        theme={theme}
        label="Output tokens"
        value={formatTokens(impacts.usage.outputTokens)}
        detail="what drives the estimate"
      />
      <Stat
        theme={theme}
        label="Models"
        value={`${period.models.length}`}
        detail={estimated > 0 ? `${estimated} estimated` : "all in EcoLogits data"}
      />
    </View>
  );
}

/**
 * Energy and CO2e per 1,000 output tokens: how efficient each model is.
 * The estimate is linear in output tokens, so this rate is a property of
 * the model and stays the same in every period. Lower is more efficient.
 */
function Efficiency({
  theme,
  order,
  period,
}: {
  theme: PluginTheme;
  order: readonly string[];
  period: FootprintPeriod;
}) {
  const models = foldModels(period.models, order);
  if (models.length === 0) return null;
  const header: TextStyle = {
    fontSize: FONT.caption,
    color: theme.colors.foregroundMuted,
  };
  const cell: TextStyle = {
    fontSize: FONT.body,
    color: theme.colors.foreground,
    fontVariant: ["tabular-nums"],
  };
  return (
    <Card theme={theme} title="Efficiency">
      <View style={{ gap: 2 }}>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Text style={{ flexShrink: 1, ...header }}>Model</Text>
          <View style={{ flex: 1 }} />
          <Text style={{ width: 68, textAlign: "right", ...header }}>Output</Text>
          <Text style={{ width: 60, textAlign: "right", ...header }}>Wh / 1k</Text>
          <Text style={{ width: 72, textAlign: "right", ...header }}>CO2e / 1k</Text>
        </View>
        {models.map((model) => {
          const output = model.impacts.usage.outputTokens;
          const perThousand = (value: number) => (output > 0 ? (value / output) * 1000 : 0);
          return (
            <View
              key={model.model}
              style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 24 }}
            >
              <SwatchDot swatch={modelSwatch(theme, order, model.model)} />
              <Text
                numberOfLines={1}
                style={{ flexShrink: 1, fontSize: FONT.body, color: theme.colors.foreground }}
              >
                {modelLabel(model.model)}
              </Text>
              {model.estimated ? (
                <Text style={{ fontSize: FONT.caption, color: theme.colors.foregroundMuted }}>
                  est.
                </Text>
              ) : null}
              <View style={{ flex: 1 }} />
              <Text style={{ width: 68, textAlign: "right", ...cell }}>
                {formatTokens(output)}
              </Text>
              <Text style={{ width: 60, textAlign: "right", ...cell }}>
                {formatEnergy(perThousand(model.impacts.energyWh))}
              </Text>
              <Text style={{ width: 72, textAlign: "right", ...cell }}>
                {formatCo2e(perThousand(model.impacts.gwpGco2eq))}
              </Text>
            </View>
          );
        })}
        <Text style={{ fontSize: FONT.caption, color: theme.colors.foregroundMuted }}>
          Energy and CO2e per 1,000 output tokens, over the selected period. Lower is more
          efficient.
        </Text>
      </View>
    </Card>
  );
}

/**
 * Estimated XERJ savings for the selected period. A counterfactual, shown as
 * a range and kept apart from the measured footprint: never subtracted
 * from it. Muted ink, no green: information, not a score.
 */
function XerjSavings({
  theme,
  period,
  baseline,
}: {
  theme: PluginTheme;
  period: FootprintPeriod;
  baseline: FootprintReport["xerjBaseline"];
}) {
  const xerj = period.xerj;
  return (
    <Card theme={theme} title="XERJ savings (estimate)">
      {xerj.searches === 0 ? (
        <Text style={{ fontSize: FONT.body, color: theme.colors.foregroundMuted }}>
          No XERJ searches in this period.
        </Text>
      ) : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", rowGap: 12, columnGap: 16 }}>
          <Stat
            theme={theme}
            label="Searches"
            value={`${xerj.searches}`}
            detail={`${xerj.withHits} with results`}
          />
          <Stat
            theme={theme}
            label="Returned to agents"
            value={formatTokens(xerj.returnedTokens)}
            detail={`plus ${formatTokens(xerj.followupTokens)} read after`}
          />
          <Stat
            theme={theme}
            label="Reading avoided"
            value={`about ${formatApprox(xerj.savedContextTokens.mid)}`}
            detail={`range ${formatTokens(xerj.savedContextTokens.low)} to ${formatTokens(xerj.savedContextTokens.high)} tokens`}
          />
          <Stat
            theme={theme}
            label="Energy not used"
            value={`about ${formatEnergy(xerj.energyWh.mid)}`}
            detail={`${formatCo2e(xerj.gwpGco2eq.mid)} CO2e, range ${formatEnergy(xerj.energyWh.low)} to ${formatEnergy(xerj.energyWh.high)}`}
          />
        </View>
      )}
      <Text style={{ fontSize: FONT.caption, color: theme.colors.foregroundMuted }}>
        {`Estimate, not a measurement. Without XERJ, a typical file hunt in your own sessions costs about ${formatTokens(baseline.huntTokens.mid)} tokens and ${baseline.huntCalls.mid} tool calls (median of ${baseline.sampleSize} hunts, measured ${baseline.measuredOn}). The saving is that, minus what XERJ returned and the files opened after the search. Energy counts only the model turns not needed (about ${baseline.outputTokensPerCall} output tokens each), because the footprint above counts output tokens only. XERJ's own energy is not counted.`}
      </Text>
    </Card>
  );
}

/** Plain-word notes about what the numbers are and are not. */function Methodology({ theme, report }: { theme: PluginTheme; report: FootprintReport }) {
  const lines = [
    "These are estimates from a model, not measurements. Read them as orders of magnitude.",
    "The estimate is driven by output tokens. Input and cached tokens do not count.",
    "Energy and water cover the usage phase only. CO2e also includes the embodied share from making the hardware.",
    report.zoneIsDefault
      ? "Electricity mix zone: each provider's EcoLogits assumption (Sweden for Mistral, USA for Anthropic), not a measured region. Set a zone in the plugin settings to override it."
      : `Electricity mix zone: ${report.zone}, set in the plugin settings.`,
    `Sessions that do not record a model are counted as ${report.defaultModel}.`,
    "Other models that are not in the EcoLogits data are estimated from a default size and marked \"est.\".",
    "Mistral GLM models take their throughput from a small table of OpenRouter measurements inside the plugin, because their EcoLogits entries have none.",
    "Mistral Large 4 is not in the EcoLogits data yet, so its official size (1.05T total / 52B active) and measured OpenRouter throughput come from a small local table.",
    `XERJ savings compare each search with a typical file hunt measured in your own journals (median of ${report.xerjBaseline.sampleSize} hunts, 3 or more read-only calls in a row).`,
    "Saved reading is shown in tokens only. Energy and CO2e use the avoided model turns, valued with the same EcoLogits method as the footprint.",
    "Searches that returned no file, and sessions where XERJ was down, count as searches with no saving.",
    "Reranked searches send text off the machine. That cost is not counted.",
  ];
  if (report.historyEstimated) {
    lines.push(
      "History from before the plugin was installed has no daily split. It is attributed to session start dates.",
    );
  }
  lines.push("Local models (for example devstral on llamacpp) run on this machine and are not counted.");
  return (
    <View style={{ gap: 8 }}>
      {lines.map((line) => (
        <View key={line} style={{ flexDirection: "row", gap: 6 }}>
          <Text style={{ fontSize: FONT.body, color: theme.colors.foregroundMuted }}>·</Text>
          <Text style={{ flex: 1, fontSize: FONT.body, color: theme.colors.foregroundMuted }}>
            {line}
          </Text>
        </View>
      ))}
    </View>
  );
}

function Body({
  theme,
  compact,
  report,
}: {
  theme: PluginTheme;
  compact: boolean;
  report: FootprintReport;
}) {
  const [kind, setKind] = useState<PeriodKind>("daily");
  const [picked, setPicked] = useState<number | null>(null);
  const all = report[kind].slice(-SCREEN_PERIODS[kind]);
  // A phone shows half the columns so each stays wide enough to press.
  const periods = compact ? all.slice(-Math.ceil(all.length / 2)) : all;
  const selected = picked !== null && picked < periods.length ? picked : periods.length - 1;
  const period = periods[selected];
  const changeKind = (next: PeriodKind) => {
    setKind(next);
    setPicked(null);
  };
  const periodTitle = period
    ? selected === periods.length - 1
      ? CURRENT_LABEL[kind]
      : formatPeriodLong(kind, period.period)
    : "";

  return (
    <View style={{ gap: compact ? 12 : 16 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <Segmented
          theme={theme}
          options={PERIOD_OPTIONS}
          value={kind}
          onChange={changeKind}
          accessibilityLabel="Period"
        />
        <Text
          style={{
            flex: 1,
            fontSize: FONT.caption,
            color: theme.colors.foregroundMuted,
            textAlign: "right",
          }}
        >
          Updated {formatAgo(report.generatedAt)} · {report.timezone}
        </Text>
      </View>
      {report.refreshError ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="TriangleAlert" size={14} color={theme.colors.statusWarning} />
          <Text style={{ flex: 1, fontSize: FONT.body, color: theme.colors.statusWarning }}>
            Showing older numbers: {report.refreshError}
          </Text>
        </View>
      ) : null}

      <Card theme={theme} title="Footprint">
        <Headline
          theme={theme}
          kind={kind}
          periods={periods}
          index={selected}
          heroSize={compact ? 26 : 30}
        />
        <PeriodBars
          theme={theme}
          kind={kind}
          periods={periods}
          order={report.models}
          selected={selected}
          onSelect={setPicked}
          height={compact ? 110 : 150}
          labelEvery={kind === "daily" ? 7 : kind === "weekly" ? 2 : compact ? 2 : 1}
        />
        <Legend theme={theme} order={report.models} periods={periods} />
      </Card>

      {period ? (
        <>
          <Card theme={theme} title={periodTitle}>
            <Stats theme={theme} period={period} />
          </Card>
          <Card theme={theme} title="By model">
            <ModelList theme={theme} order={report.models} period={period} />
          </Card>
          <Efficiency theme={theme} order={report.models} period={period} />
          <XerjSavings theme={theme} period={period} baseline={report.xerjBaseline} />
        </>
      ) : null}

      <Card theme={theme} title="Methodology">
        <Methodology theme={theme} report={report} />
      </Card>

      <Text style={{ fontSize: FONT.caption, color: theme.colors.foregroundMuted }}>
        Estimated with the EcoLogits methodology from output tokens in local agent logs.
      </Text>
    </View>
  );
}

export function FootprintScreen({ theme, layout }: PluginScreenProps) {
  const { data, error, isPending, refetch, isRefetching } = useFootprintReport();
  const padding = layout.compact ? 16 : 24;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding, alignItems: "center" }}
    >
      <View style={{ width: "100%", maxWidth: MAX_CONTENT_WIDTH }}>
        {data ? (
          <Body theme={theme} compact={layout.compact} report={data} />
        ) : (
          <View style={{ gap: 12, paddingVertical: 48, alignItems: "center" }}>
            <Icon
              name={isPending ? "Hourglass" : "CircleAlert"}
              size={20}
              color={isPending ? theme.colors.foregroundMuted : theme.colors.statusDanger}
            />
            <Text
              style={{ fontSize: FONT.title, color: theme.colors.foreground, textAlign: "center" }}
            >
              {isPending ? "Computing footprint..." : "Could not compute footprint"}
            </Text>
            {error ? (
              <Text
                style={{
                  fontSize: FONT.body,
                  color: theme.colors.foregroundMuted,
                  textAlign: "center",
                }}
              >
                {error.message}
              </Text>
            ) : null}
            {!isPending ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Try again"
                disabled={isRefetching}
                onPress={() => void refetch()}
                style={({ hovered }: HoverState) => ({
                  paddingVertical: 6,
                  paddingHorizontal: 12,
                  borderRadius: 8,
                  backgroundColor: hovered ? theme.colors.surface1 : theme.colors.surface2,
                })}
              >
                <Text style={{ fontSize: FONT.body, color: theme.colors.foreground }}>
                  {isRefetching ? "Trying..." : "Try again"}
                </Text>
              </Pressable>
            ) : null}
          </View>
        )}
      </View>
    </ScrollView>
  );
}
