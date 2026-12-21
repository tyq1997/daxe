/** TAN-11022：当前/未来/历史分组，供视图与单测复用。 */
export function groupCycles(cycles) {
    const byStart = (a, b) => a.startsAt.localeCompare(b.startsAt);
    return {
        active: cycles.filter((c) => c.status === 'active').sort(byStart),
        upcoming: cycles.filter((c) => c.status === 'upcoming').sort(byStart),
        history: cycles.filter((c) => c.status === 'completed').sort((a, b) => b.startsAt.localeCompare(a.startsAt)),
    };
}
export function progressPercent(cycle) {
    return Math.round(cycle.progress * 100);
}
//# sourceMappingURL=view.js.map