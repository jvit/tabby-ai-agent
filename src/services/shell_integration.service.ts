import { Injectable } from "@angular/core";
import { ConfigService, ProfilesService } from "tabby-core";
import { ShellIntegrationInjector } from "../lib/shell_integration_injector";

interface NewTabParametersLike {
  inputs?: Record<string, any>;
}

/**
 * Installs a fail-safe wrapper around ProfilesService.newTabParametersForProfile
 * so that newly opened *local* shell tabs are launched with a non-destructive
 * OSC 133 shell-integration wrapper (see ShellIntegrationInjector).
 *
 * Design constraints:
 * - Never edits user dotfiles.
 * - Only active when aiAgent.injectShellIntegration is enabled.
 * - Fully reversible / transparent: any error falls back to the original call.
 * - Only affects *new* tabs; already-open tabs keep the heuristic fallback.
 */
@Injectable({ providedIn: "root" })
export class ShellIntegrationService {
  private installed = false;
  private readonly injector: ShellIntegrationInjector;

  constructor(
    private config: ConfigService,
    private profiles: ProfilesService,
  ) {
    this.injector = new ShellIntegrationInjector(
      () => this.config.store.aiAgent?.injectShellIntegration === true,
    );
  }

  /**
   * Idempotently patches ProfilesService. Safe to call multiple times.
   * Called eagerly once the plugin is loaded.
   */
  install(): void {
    if (this.installed) {
      return;
    }
    this.installed = true;

    const target = this.profiles as any;
    if (typeof target.newTabParametersForProfile !== "function") {
      return;
    }

    const original = target.newTabParametersForProfile.bind(this.profiles);
    target.newTabParametersForProfile = async (profile: any) => {
      const params = await original(profile);
      try {
        return this.patchParameters(params);
      } catch {
        // Never break tab opening because of injection failures.
        return params;
      }
    };
  }

  /** Rewrites local profile options inside NewTabParameters.inputs, if present. */
  private patchParameters(
    params: NewTabParametersLike | null,
  ): NewTabParametersLike | null {
    if (!params || !params.inputs) {
      return params;
    }

    const inputs: Record<string, any> = params.inputs;

    for (const key of Object.keys(inputs)) {
      // Case A: inputs[key] is an object that directly carries local options.
      if (this.injector.looksLikeLocalProfile(inputs[key])) {
        const wrapped = this.injector.wrapLocalProfile(inputs[key]);
        if (wrapped.options !== inputs[key].options) {
          inputs[key] = wrapped;
        }
        continue;
      }
      // Case B: inputs[key] is a container whose .options look like a local profile.
      const container = inputs[key];
      if (container && this.injector.looksLikeLocalProfile(container.options)) {
        const wrapped = this.injector.wrapLocalProfile(container.options);
        if (wrapped.options !== container.options) {
          inputs[key] = { ...container, options: wrapped.options };
        }
      }
    }

    return params;
  }
}
