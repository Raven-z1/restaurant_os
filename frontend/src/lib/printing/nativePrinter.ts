import { Capacitor, registerPlugin } from "@capacitor/core";

export interface PairedBluetoothDevice {
  name: string;
  macAddress: string;
}

export interface ThermalPrinterPlugin {
  printLanTcp(options: {
    ip: string;
    port: number;
    dataBase64: string;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; bytesSent?: number }>;

  listPairedBluetooth(): Promise<{ devices: PairedBluetoothDevice[] }>;

  printBluetoothSpp(options: {
    macAddress: string;
    dataBase64: string;
  }): Promise<{ ok: boolean; bytesSent?: number }>;

  checkLanPrinter(options: {
    ip: string;
    port: number;
  }): Promise<{ online: boolean }>;
}

export const ThermalPrinter =
  registerPlugin<ThermalPrinterPlugin>("ThermalPrinter");

export function isAndroidNative(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
}
