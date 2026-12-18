/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

// Small SVG grouped bar chart: one group per row of `data`, one bar per
// series. Heights scale to the largest value; colors are CSS custom
// properties so the chart follows the theme.

const W = 320
const H = 120
const PAD_BOTTOM = 18
const VALUE_LABEL_PAD = 12 // room for the 7px .bars-value text and its offset
const GAP = 0.3 // share of a group's width left empty

/**
 * Bar rectangles for the data: x / width per group and series, height
 * scaled to the largest value (at least 1, so all-zero data draws flat).
 * @param {object[]} data
 * @param {{ key: string }[]} series
 * @param {number} [topPadding] space above the bars for value labels
 */
export function barLayout(data, series, topPadding = 0) {
    const max = Math.max(
        1,
        ...data.flatMap((d) =>
            series.map((s) => (Number.isFinite(d[s.key]) ? d[s.key] : 0))
        )
    )
    const groupW = data.length ? W / data.length : W
    const barW = series.length ? (groupW * (1 - GAP)) / series.length : 0
    const baseline = H - PAD_BOTTOM
    const plotH = baseline - topPadding
    return {
        max,
        groupW,
        bars: data.flatMap((d, gi) =>
            series.map((s, si) => {
                const v = Number.isFinite(d[s.key]) ? d[s.key] : 0
                const h = (v / max) * plotH
                return {
                    group: gi,
                    key: s.key,
                    value: v,
                    x: gi * groupW + (groupW * GAP) / 2 + si * barW,
                    y: baseline - h,
                    width: barW,
                    height: h,
                }
            })
        ),
    }
}

/**
 * @param {object} props
 * @param {object[]} props.data      rows, e.g. { week, approved, … }
 * @param {{ key: string, label: string, color: string }[]} props.series
 * @param {string} props.labelKey    row field shown under each group
 * @param {(v: any) => string} [props.formatLabel]
 * @param {string} props.label       accessible name of the chart
 * @param {boolean} [props.showValues] show a value above each bar
 */
export default function Bars({
    data,
    series,
    labelKey,
    formatLabel = String,
    label,
    showValues = false,
}) {
    const { bars, groupW } = barLayout(
        data,
        series,
        showValues ? VALUE_LABEL_PAD : 0
    )
    const color = Object.fromEntries(series.map((s) => [s.key, s.color]))
    const name = Object.fromEntries(series.map((s) => [s.key, s.label]))
    return (
        <figure className="chart bars" aria-label={label}>
            <svg
                viewBox={`0 0 ${W} ${H}`}
                className="bars-svg"
                role="img"
                preserveAspectRatio="xMidYMid meet"
            >
                <title>{label}</title>
                <line
                    x1="0"
                    x2={W}
                    y1={H - PAD_BOTTOM}
                    y2={H - PAD_BOTTOM}
                    stroke="var(--line-strong)"
                />
                {bars.map((b) => (
                    <rect
                        key={`${b.group}-${b.key}`}
                        className="bar"
                        x={b.x}
                        y={b.y}
                        width={b.width}
                        height={b.height}
                        rx="2"
                        fill={color[b.key]}
                    >
                        <title>{`${formatLabel(data[b.group][labelKey])} · ${name[b.key]}: ${b.value}`}</title>
                    </rect>
                ))}
                {showValues &&
                    bars.map((b) => (
                        <text
                            key={`value-${b.group}-${b.key}`}
                            className="bars-value"
                            x={b.x + b.width / 2}
                            y={b.y - 3}
                            textAnchor="middle"
                            aria-hidden="true"
                        >
                            {b.value}
                        </text>
                    ))}
                {data.map((d, i) => (
                    <text
                        key={i}
                        className="bars-label"
                        x={i * groupW + groupW / 2}
                        y={H - 4}
                        textAnchor="middle"
                    >
                        {formatLabel(d[labelKey])}
                    </text>
                ))}
            </svg>
            <BarLegend series={series} />
        </figure>
    )
}

/** Render the shared legend for a bar chart's series. */
export function BarLegend({ series }) {
    return (
        <ul className="chart-legend chart-legend-row">
            {series.map((s) => (
                <li key={s.key}>
                    <span
                        className="chart-swatch"
                        style={{ background: s.color }}
                        aria-hidden="true"
                    />
                    <span className="chart-legend-label">{s.label}</span>
                </li>
            ))}
        </ul>
    )
}
