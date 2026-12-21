import type { SidebarState, ThemeState } from '../../app/state.ts';
export interface SidebarTeamItem {
    id: string;
    name: string;
    key: string;
    role?: string;
    /** TAN-11005：父团队 id；null/缺省表示根团队。 */
    parentTeamId?: string | null;
}
export interface TeamTreeNode {
    team: SidebarTeamItem;
    /** 0 = 根团队；每下一层 +1。 */
    depth: number;
}
/**
 * 把团队列表拍平成带层级的顺序（父在前，子紧随其后）。
 *
 * - 父团队不在列表里（无权限/已删除）时按根团队处理，不会丢团队；
 * - 数据异常成环时用 visited 兜底，保证每个团队只出现一次。
 */
export declare function flattenTeamTree(teams: SidebarTeamItem[]): TeamTreeNode[];
/** 团队层级树：侧栏显示父子关系，点击切换当前团队。 */
export declare function SidebarTeamTree(teams: SidebarTeamItem[], currentTeamId: string | null): string;
/** 仅在真实团队存在时渲染；无团队返回空串，不显示任何占位团队名/key。 */
export declare function SidebarTeamSection(teams: SidebarTeamItem[], currentTeamId: string | null): string;
export declare function Sidebar(state: SidebarState): string;
export declare function Topbar(): string;
export declare function DetailDrawer(): string;
/** 主内容区（首页）：设置页切换回来时复用它，避免复制一份模板。 */
export declare function Content(): string;
export declare function Shell(state: SidebarState, theme: ThemeState): string;
