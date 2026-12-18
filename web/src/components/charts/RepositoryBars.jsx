/**
 * Copyright NorthernCaptain, 2026
 * MIT license.
 */

import { BarLegend } from "./Bars.jsx"

/** Render grouped review counts scaled across all repositories and series. */
export default function RepositoryBars({ repositories, series }) {
    const rows = repositories.map((repo) => ({
        name: repo.repo,
        values: series.map((s) => ({ ...s, value: repo[s.key] || 0 })),
    }))
    const max = Math.max(
        1,
        ...rows.flatMap((r) => r.values.map((v) => v.value))
    )
    return (
        <figure className="chart" aria-label="Reviews per repository">
            <div className="rv-repo-bars">
                {rows.map((row) => (
                    <div key={row.name} className="rv-repo-bar-group">
                        <span className="rv-repo-bar-name">{row.name}</span>
                        {row.values.map((v) => (
                            <div
                                className="rv-repo-bar-row"
                                key={v.key}
                                role="img"
                                aria-label={`${row.name} · ${v.label}: ${v.value}`}
                            >
                                <div className="rv-repo-bar-track">
                                    <div
                                        className="rv-repo-bar"
                                        style={{
                                            width: `${(v.value / max) * 100}%`,
                                            background: v.color,
                                        }}
                                    />
                                </div>
                                <span>{v.value}</span>
                            </div>
                        ))}
                    </div>
                ))}
            </div>
            <BarLegend series={series} />
        </figure>
    )
}
