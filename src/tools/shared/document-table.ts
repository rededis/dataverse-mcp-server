// What the record documents tools need of a record's table, and how they read
// a percent-encoded name: shared by list_record_documents (#200) and
// download_record_document (#94).

import { type EntitySetCatalog, unknownEntitySet } from "./paths.js";

interface TableDefinition {
  EntitySetName?: string;
  LogicalName?: string;
  PrimaryIdAttribute?: string;
  IsDocumentManagementEnabled?: boolean;
}

/** What the documents tools need of the record's table. */
export interface Table {
  entitySet: string;
  logicalName: string;
  primaryId: string;
  documentManagement: boolean;
}

const TABLE_SELECT =
  "EntitySetName,LogicalName,PrimaryIdAttribute,IsDocumentManagementEnabled";

/**
 * The record's table, by its entity set; an unknown one is refused. Looked
 * up through a catalog: the server's, which then needs no lookup of its own
 * for the name (ADR-0002 §4), or one on the call's client.
 */
export async function tableOf(
  catalog: EntitySetCatalog,
  entitySet: string,
): Promise<Table> {
  const table = await catalog.lookUp<TableDefinition>(entitySet, TABLE_SELECT);
  if (!table?.LogicalName || !table.PrimaryIdAttribute) {
    throw unknownEntitySet(entitySet);
  }
  return {
    entitySet,
    logicalName: table.LogicalName,
    primaryId: table.PrimaryIdAttribute,
    documentManagement: table.IsDocumentManagementEnabled === true,
  };
}

/** A percent-encoded segment decoded, or as it is when it does not decode. */
export function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
