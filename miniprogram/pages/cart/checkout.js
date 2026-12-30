const { money } = require('../../utils/order-view');
function changeSummary(previous, changes) {
  return changes
    .map((p) => {
      const before = previous.find((l) => l.id === p.id);
      const describe = (item) => item.name + ' ' + item.spec + ' ¥' + money(item.price);
      return before ? describe(before) + ' → ' + describe(p) : describe(p);
    })
    .join('\n');
}
function selection(d, next) {
  const previousBuilding = (d.settings.buildings || [])[d.buildingIndex];
  const previousSlot = d.slots[d.slotIndex];
  const slots = next.slots.filter((s) => s.remaining > 0);
  const buildingIndex = next.settings.buildings.indexOf(previousBuilding);
  const slotIndex = slots.findIndex(
    (s) =>
      previousSlot &&
      s.id === previousSlot.id &&
      s.start === previousSlot.start &&
      s.end === previousSlot.end
  );
  const invalidBuilding = previousBuilding && buildingIndex < 0;
  const invalidSlot = d.mode === 'scheduled' && previousSlot && slotIndex < 0;
  const changed = next.products.filter((p) =>
    d.lines.some(
      (l) => l.id === p.id && (l.price !== p.price || l.name !== p.name || l.spec !== p.spec)
    )
  );
  return {
    settings: next.settings,
    slots,
    buildingIndex,
    slotIndex,
    error: '',
    closed: next.closed,
    immediateBlocked: next.immediateBlocked,
    selectionNote:
      invalidBuilding || invalidSlot ? '配送选项已变化，请重新选择楼栋或预约时段。' : '',
    quoteNote: changed.length ? changeSummary(d.lines, changed) : d.quoteNote,
  };
}
function submission(d, building, slot, key) {
  return {
    key,
    mode: d.mode,
    slotId: slot && slot.id,
    slotEnd: slot && slot.end,
    items: d.lines.map(({ id, quantity, price, name, spec }) => ({
      id,
      quantity,
      price,
      name,
      spec,
    })),
    address: { name: d.name, phone: d.phone, building, room: d.room },
    missing: d.missing,
    leaveAtDoor: false,
  };
}
module.exports = { changeSummary, selection, submission };
