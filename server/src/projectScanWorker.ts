import { parentPort, workerData } from "node:worker_threads";
import { scanProjects, type ScanConfig } from "./projectScan.js";

parentPort?.postMessage(scanProjects(workerData as ScanConfig));
