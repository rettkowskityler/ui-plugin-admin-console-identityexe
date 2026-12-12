import { SailpointPluginService } from './sailpoint-plugin.service';

export type ReportCategory =
  | 'Accounts & Sources'
  | 'Governance & Certifications'
  | 'Identities & Access'
  | 'Security & Compliance'
  | 'Custom';

export type ReportFilterType =
  | 'multiselect'
  | 'select'
  | 'date'
  | 'text'
  | 'number'
  | 'boolean';

export interface ReportFilterOption {
  label: string;
  value: string;
  badge?: string;
  description?: string;
  count?: number;
}

export interface ReportFilterField {
  key: string;
  label: string;
  type: ReportFilterType;
  description?: string;
  placeholder?: string;
  options?: ReportFilterOption[];
  defaultValue?: unknown;
  required?: boolean;
  /** If true, changing this filter triggers `onFilterChange` to dynamically refresh columns/options */
  triggersColumnDiscovery?: boolean;
}

export interface ReportColumnDefinition {
  /** Dot-path or key in the output row object, e.g. 'nativeIdentity' or 'attributes.department' */
  key: string;
  /** Friendly column header displayed in UI table and CSV export */
  label: string;
  /** Grouping category in the column picker UI */
  group: string;
  /** Whether this column is selected by default when the report opens */
  defaultSelected?: boolean;
  /** Optional formatting hint */
  type?: 'string' | 'boolean' | 'date' | 'number' | 'badge' | 'json';
  /** Optional description or source attribution */
  description?: string;
}

export interface ReportDynamicMetadata {
  filters: ReportFilterField[];
  availableColumns: ReportColumnDefinition[];
  defaultFilters: Record<string, any>;
  notes?: string;
}

export interface ReportSummaryMetric {
  label: string;
  value: string | number;
  icon?: string;
  tone?: 'primary' | 'success' | 'warn' | 'danger' | 'info';
  subtext?: string;
}

export interface ReportArtifactFile {
  id: string;
  name: string;
  description?: string;
  mimeType: string;
  content: string;
  rowCount?: number;
}

export interface ReportExecutionResult {
  rows: Record<string, any>[];
  totalCount: number;
  summaryMetrics?: ReportSummaryMetric[];
  warnings?: string[];
  artifacts?: ReportArtifactFile[];
}

export interface ReportExecutionContext {
  plugin: SailpointPluginService;
  reportProgress: (message: string, percent: number, rowsLoaded?: number) => void;
}

export interface ReportRunParams {
  filters: Record<string, any>;
  selectedColumns: string[];
}

/**
 * Contract that every modular `.report.ts` file in `src/app/reports/` implements.
 * Dropping a new `*.report.ts` file exporting a `ReportPluginModule` into `src/app/reports/`
 * causes `scripts/discover-reports.mjs` to automatically register it in the Report Center.
 */
export interface ReportPluginModule {
  /** Unique slug ID (e.g. 'multi-source-accounts') */
  id: string;
  /** Display name in the Report Center catalog */
  name: string;
  /** Detailed description of what this report extracts and how it works */
  description: string;
  /** Report catalog category */
  category: ReportCategory;
  /** PrimeIcons class (e.g. 'pi pi-database') */
  icon: string;
  /** Semantic version of the report module */
  version: string;
  /** Author of the report module */
  author: string;
  /** Search/filter tags */
  tags: string[];
  /** SailPoint ISC REST API endpoints used by this report */
  endpointsUsed: string[];
  /** Populated automatically by the report registry with the source file name */
  fileName?: string;
  /** Optional raw TypeScript source code for the in-app Code Inspector */
  sourceCodePreview?: string;

  /**
   * Initializes filters and available columns dynamically from the live tenant
   * (e.g. fetching sources, authoritative identity profiles, identity attributes, etc.).
   */
  loadMetadata(ctx: ReportExecutionContext): Promise<ReportDynamicMetadata>;

  /**
   * Optional reactive hook invoked when a filter marked `triggersColumnDiscovery: true` changes
   * (e.g. when the user selects specific Sources in the Multi-Source Accounts Report, discover their schema attributes).
   */
  onFilterChange?(
    ctx: ReportExecutionContext,
    currentFilters: Record<string, any>,
    currentMetadata: ReportDynamicMetadata
  ): Promise<Partial<ReportDynamicMetadata> | void>;

  /**
   * Runs the report against the live SailPoint ISC tenant and returns rows, metrics, and optional downloadable artifacts.
   */
  run(ctx: ReportExecutionContext, params: ReportRunParams): Promise<ReportExecutionResult>;
}
