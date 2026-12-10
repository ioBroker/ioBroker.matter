import { Schema } from '@matter/main/model';
import * as CustomClusters from './custom-clusters/clusters/index';

const customClusterIds = new Set<number | undefined>(
    Object.values(CustomClusters).map(Cluster => Schema.Required(Cluster).id),
);

/**
 * Whether the ioBroker object id of an attribute state uses the hex attribute id although the matter.js model knows
 * the attribute's name. True for attributes of the custom clusters and for manufacturer-specific attributes added to
 * standard clusters, whose id carries the vendor id in the upper 16 bits (Matter 1.6 Core spec 7.21.2.1). The model
 * did not know these attributes in earlier versions, so existing objects and scripts use the hex id.
 */
export function keepsHexAttributeStateId(clusterId: number, attributeId: number): boolean {
    return attributeId > 0xffff || customClusterIds.has(clusterId);
}
