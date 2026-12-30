// Session registry compat view: the PluginRegistry read surface (live
// maps/lists, toolSpecs, createContext) backed by the spine services. All
// registrations flow through the chokepoint methods below so the service
// gates (duplicate checks, persistence SPI) stay authoritative while the
// map-shaped views mirror them for host consumers (runtime.ts adopts
// `session.registry.tools`; probes register through createContext).
import type { PermissionsService } from "@innocenceharness/harness-permissions";
import type { ProvidersService } from "@innocenceharness/harness-providers";
import type { SessionService } from "@innocenceharness/harness-session";
import type { MessageProcessor } from "@innocenceharness/harness-session";
import type { SkillsService } from "@innocenceharness/harness-skills";
import type { Tool, ToolExecutionMiddleware, ToolGroup, ToolsService } from "@innocenceharness/harness-tools";
import type { PolicyRule } from "@innocenceharness/harness-permissions";
import type { Provider, ToolSpec } from "@innocenceharness/harness-providers";
import type { Logger, PluginContext } from "./registry";
import type { Skill } from "@innocenceharness/harness-skills";

/**
 * Read-only compat view over the spine services. Tools/providers/skills are
 * mirrored at the registration chokepoints (the spine services expose no
 * full-map iteration); policy rules, tool middlewares and processors expose
 * the services' live arrays (never snapshots). Processors registered before
 * the session service mounts are held here in order and flushed 1:1 when it
 * does — the provider needed to construct that service is only resolvable
 * after the host plugins have registered theirs.
 */
export class SessionRegistryView {
  private readonly registeredTools = new Map<string, Tool>();
  private readonly registeredToolOrder: Tool[] = [];
  private readonly toolOwners = new Map<string, symbol>();
  private readonly subscribers = new Set<() => void>();
  private readonly registeredProviders = new Map<string, Provider>();
  private readonly registeredSkills = new Map<string, Skill>();
  private readonly registeredProcessors: MessageProcessor[] = [];
  private sessionService: SessionService | undefined;

  constructor(
    private readonly toolsService: ToolsService,
    private readonly providersService: ProvidersService,
    private readonly skillsService: SkillsService,
    private readonly permissionsService: PermissionsService,
  ) {}

  get tools(): ReadonlyMap<string, Tool> {
    return this.registeredTools;
  }

  get providers(): ReadonlyMap<string, Provider> {
    return this.registeredProviders;
  }

  get skills(): ReadonlyMap<string, Skill> {
    return this.registeredSkills;
  }

  /** Registered rules in registration order (the permissions service's live array). */
  get policyRules(): readonly PolicyRule[] {
    return this.permissionsService.policyRules();
  }

  /** Execution middleware in registration order, later = inner layer (live array). */
  get toolMiddlewares(): readonly ToolExecutionMiddleware[] {
    return this.toolsService.middlewares();
  }

  /** Registered processors in registration order (this view's live array). */
  get messageProcessors(): readonly MessageProcessor[] {
    return this.registeredProcessors;
  }

  /** Live registration-order tool list; the spawner's selection base. */
  get toolsInRegistrationOrder(): readonly Tool[] {
    return this.registeredToolOrder;
  }

  /** Provider-facing descriptions of every registered tool. */
  toolSpecs(): ToolSpec[] {
    return this.toolsService.specs();
  }

  /** Binds the late-mounted session service and flushes queued processors in order. */
  bindSessionService(service: SessionService): void {
    this.sessionService = service;
    for (const processor of this.registeredProcessors) {
      service.registerProcessor(processor);
    }
  }

  /** Single registration chokepoints: the service gate first, the mirror on success. */
  registerTool = (tool: Tool): void => {
    this.toolsService.register(tool);
    this.registeredTools.set(tool.name, tool);
    this.registeredToolOrder.push(tool);
  };

  /** 和静态登记一样，先由真实服务裁决，再原位更新缓存索引与派生工具列表。 */
  createToolGroup = (): ToolGroup => {
    const group = this.toolsService.createGroup!();
    const owner = Symbol();
    let previous: string[] = [];
    const publish = (accepted: readonly Tool[]) => {
      for (const name of previous) {
        if (this.toolOwners.get(name) !== owner) continue;
        this.registeredTools.delete(name);
        this.toolOwners.delete(name);
      }
      for (const tool of accepted) {
        this.registeredTools.set(tool.name, tool);
        this.toolOwners.set(tool.name, owner);
      }
      previous = accepted.map((tool) => tool.name);
      this.registeredToolOrder.length = 0;
      for (const tool of this.registeredTools.values()) this.registeredToolOrder.push(tool);
      for (const refresh of this.subscribers) refresh();
    };
    return {
      get limited() { return group.limited; },
      replace(tools) {
        const accepted = group.replace(tools);
        publish(accepted);
        return accepted;
      },
      dispose() {
        group.dispose();
        if (previous.length) publish([]);
      },
    };
  };

  /** 子代理只跟随派发时选定的名称与原来源，不扩展至新工具或其他来源的同名工具。 */
  childSelection(tools: readonly Tool[]) {
    const selected = tools.map(({ name, readOnly, sideEffect }) => ({
      name, readOnly, sideEffect, owner: this.toolOwners.get(name),
    }));
    if (!selected.some(({ owner }) => owner)) return undefined;
    return (group: ToolGroup) => {
      const refresh = () => group.replace(selected.flatMap(({ name, owner, readOnly, sideEffect }) => {
        const tool = this.registeredTools.get(name);
        return tool && owner === this.toolOwners.get(name) && tool.readOnly === readOnly && tool.sideEffect === sideEffect
          ? [tool] : [];
      }));
      refresh();
      this.subscribers.add(refresh);
      return () => { this.subscribers.delete(refresh); group.dispose(); };
    };
  }

  registerProvider = (provider: Provider): void => {
    this.providersService.register(provider);
    this.registeredProviders.set(provider.id, provider);
  };

  registerSkill = (skill: Skill): void => {
    this.skillsService.register(skill);
    this.registeredSkills.set(skill.name, skill);
  };

  registerPolicyRule = (rule: PolicyRule): void => {
    this.permissionsService.registerPolicyRule(rule);
  };

  registerMessageProcessor = (processor: MessageProcessor): void => {
    this.registeredProcessors.push(processor);
    this.sessionService?.registerProcessor(processor);
  };

  registerToolMiddleware = (middleware: ToolExecutionMiddleware): void => {
    this.toolsService.registerMiddleware(middleware);
  };

  /** A PluginContext shaped exactly like the legacy registry's. */
  createContext(pluginName: string, log: Logger): PluginContext {
    return {
      registerTool: this.registerTool,
      registerProvider: this.registerProvider,
      registerSkill: this.registerSkill,
      registerPolicyRule: this.registerPolicyRule,
      registerMessageProcessor: this.registerMessageProcessor,
      registerToolMiddleware: this.registerToolMiddleware,
      log: (level, msg, data) => log(level, `[${pluginName}] ${msg}`, data),
    };
  }
}
