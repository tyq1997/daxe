import { type ReactElement } from 'react';
import type { TeamHierarchy } from './api.ts';
export interface TeamHierarchyApi {
    getHierarchy(teamId: string): Promise<TeamHierarchy>;
    setParent(teamId: string, input: {
        parentTeamId: string | null;
    }): Promise<TeamHierarchy>;
    setInheritance(teamId: string, input: {
        inheritStates?: boolean;
        inheritCycles?: boolean;
        inheritLabels?: boolean;
    }): Promise<TeamHierarchy>;
}
export interface TeamHierarchyPanelProps {
    teamId: string;
    api: TeamHierarchyApi;
    /** owner/admin 才能改；viewer/member 只读。真正的门禁在服务端。 */
    canEdit: boolean;
    onChanged?: () => void;
    /** 把加载到的层级回传给上层（用于把继承来的领域置为只读，不重复请求）。 */
    onHierarchy?: (hierarchy: TeamHierarchy | null) => void;
}
/**
 * 团队层级与设置继承面板（TAN-11005）。
 *
 * 只调用真实层级 API：父团队、继承开关、每个领域的配置来源都来自
 * `/api/teams/:id/hierarchy`；没有后端能力的字段（如跨团队合并状态）不在这里伪造。
 */
export declare function TeamHierarchyPanel({ teamId, api, canEdit, onChanged, onHierarchy }: TeamHierarchyPanelProps): ReactElement;
