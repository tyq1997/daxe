/** 设备管理面板（M8-1）：配对码、设备列表（在线/延迟/版本）、吊销。 */
import { type DevicesApi } from './devices-api.ts';
export interface DevicesPanelProps {
    api?: DevicesApi;
    /** 轮询间隔，默认 5s。 */
    pollMs?: number;
}
export declare function DevicesPanel({ api, pollMs }: DevicesPanelProps): JSX.Element;
