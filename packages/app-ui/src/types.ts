export interface SearchResult {
  key: string;
  title: string;
  status: string | null;
  source: "local" | "jira";
  updatedAt?: string;
}
