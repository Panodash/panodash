import type { ConnectorDefinition, StreamDefinition, WidgetDefinition } from './types';

const connectors = new Map<string, ConnectorDefinition>();
const widgets = new Map<string, WidgetDefinition>();

export function registerConnector(connector: ConnectorDefinition): void {
  if (connectors.has(connector.id)) {
    throw new Error(`Connector '${connector.id}' is already registered`);
  }
  connectors.set(connector.id, connector);
}

export function getConnector(id: string): ConnectorDefinition | undefined {
  return connectors.get(id);
}

export function allConnectors(): ConnectorDefinition[] {
  return [...connectors.values()];
}

export function getStreamDefinition(
  connectorId: string,
  streamType: string,
): StreamDefinition | undefined {
  return connectors.get(connectorId)?.streams.find((stream) => stream.id === streamType);
}

export function clearConnectorRegistry(): void {
  connectors.clear();
}

export function registerWidget(widget: WidgetDefinition): void {
  if (widgets.has(widget.type)) {
    throw new Error(`Widget '${widget.type}' is already registered`);
  }
  widgets.set(widget.type, widget);
}

export function getWidget(type: string): WidgetDefinition | undefined {
  return widgets.get(type);
}

export function allWidgets(): WidgetDefinition[] {
  return [...widgets.values()];
}

export function clearWidgetRegistry(): void {
  widgets.clear();
}
