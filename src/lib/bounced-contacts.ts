export type AddressRow = { id: string; contact_id: string; email: string; status: string; is_primary: boolean; consent_at: string | null; consent_source: string | null };

/**
 * What to change so the chosen bounced addresses leave the contact list. A contact with another address is kept,
 * and gets a new main address if the bounced one was its main one. `addresses` is every address of the affected contacts.
 */
export function planBouncedRemoval(addresses: AddressRow[], chosenIds: string[]) {
  const chosen = new Set(chosenIds);
  const goes = (row: AddressRow) => chosen.has(row.id) && row.status === "bounced";
  const contactIds = [...new Set(addresses.filter(goes).map((row) => row.contact_id))];
  const deleteContactIds: string[] = [];
  const deleteAddressIds: string[] = [];
  const promote: AddressRow[] = [];
  for (const contactId of contactIds) {
    const own = addresses.filter((row) => row.contact_id === contactId);
    const kept = own.filter((row) => !goes(row));
    if (!kept.length) { deleteContactIds.push(contactId); continue; }
    deleteAddressIds.push(...own.filter(goes).map((row) => row.id));
    if (!kept.some((row) => row.is_primary)) promote.push(kept.find((row) => row.status === "subscribed") ?? kept[0]);
  }
  return { deleteContactIds, deleteAddressIds, promote };
}
