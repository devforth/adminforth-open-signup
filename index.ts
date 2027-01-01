import AdminForth, { AdminForthPlugin, Filters, suggestIfTypo, AdminForthDataTypes } from "adminforth";
import type { IAdminForth, IHttpServer, AdminForthComponentDeclaration, AdminForthResourceColumn, AdminForthResource, BeforeLoginConfirmationFunction, HttpExtra } from "adminforth";
import type { PluginOptions } from './types.js';
import { randomUUID } from 'crypto';
import { z } from "zod";

const completeVerifiedSignupBodySchema = z.object({
  token: z.string(),
  password: z.string(),
}).strict();

const signupBodySchema = z.object({
  email: z.string(),
  url: z.string(),
  password: z.string().optional(),
}).strict();


export default class OpenSignupPlugin extends AdminForthPlugin {
  options: PluginOptions;
  emailField: AdminForthResourceColumn;
  passwordField: AdminForthResourceColumn;
  authResource: AdminForthResource;
  emailConfirmedField?: AdminForthResourceColumn;
  
  adminforth: IAdminForth;

  constructor(options: PluginOptions) {
    super(options, import.meta.url);
    this.options = options;
    this.shouldHaveSingleInstancePerWholeApp = () => true;
  }


  async modifyResourceConfig(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    super.modifyResourceConfig(adminforth, resourceConfig);

    if (!this.options.emailField) {
      throw new Error(`emailField is required and should be a name of field in auth resource`);
    }

    // find field with name resourceConfig.emailField in adminforth.auth.usersResourceId and show error if it doesn't exist
    const authResource = adminforth.config.resources.find(r => r.resourceId === adminforth.config.auth.usersResourceId);
    if (!authResource) {
      throw new Error(`Resource with id config.auth.usersResourceId=${adminforth.config.auth.usersResourceId} not found`);
    }
    this.authResource = authResource;

    if (this.options.confirmEmails) {
      if (!this.options.confirmEmails.adapter) {
        throw new Error(`confirmEmails.adapter is required and should be a name of field in auth resource`);
      }
      if (!this.options.confirmEmails.emailConfirmedField) {
        throw new Error(`confirmEmails.emailConfirmedField is required and should be a name of field in auth resource`);
      }
      const emailConfirmedField = this.authResource.columns.find(f => f.name === this.options.confirmEmails.emailConfirmedField);
      if (!emailConfirmedField) {
        const similar = suggestIfTypo(this.authResource.columns.map(f => f.name), this.options.confirmEmails.emailConfirmedField);
        throw new Error(`Field with name ${this.options.confirmEmails.emailConfirmedField} not found in resource ${this.authResource.resourceId}.
          ${similar ? `Did you mean ${similar}?` : ''}
        `);
      }
      this.emailConfirmedField = emailConfirmedField;
    }

    const emailField = authResource.columns.find(f => f.name === this.options.emailField);
    if (!emailField) {
      const similar = suggestIfTypo(authResource.columns.map(f => f.name), this.options.emailField);

      throw new Error(`Field with name ${this.options.emailField} not found in resource ${authResource.resourceId}.
        ${similar ? `Did you mean ${similar}?` : ''}
      `);
    }
    this.emailField = emailField;

    if (!this.options.passwordField) {
      throw new Error(`passwordField is required to get password constraints and should be a name of virtual field in auth resource`);
    }

    const passwordField: AdminForthResourceColumn = authResource.columns.find(f => f.name === this.options.passwordField);
    if (!passwordField) {
      const similar = suggestIfTypo(authResource.columns.map(f => f.name), this.options.passwordField);
      throw new Error(`Field with name ${this.options.passwordField} not found in resource ${authResource.resourceId}.
        ${similar ? `Did you mean ${similar}?` : ''}
      `);
    }
    this.passwordField = passwordField;

    (adminforth.config.customization.loginPageInjections.underLoginButton as AdminForthComponentDeclaration[]).push({ 
      file: this.componentPath('SignupUnderLogin.vue'), meta: { afOrder: this.options.loginPageComponentOrder }
    });
    adminforth.config.customization.customPages.push({
      path: '/signup',
      component: { 
        file: this.componentPath('SignupPage.vue'), 
        meta: { 
          sidebarAndHeader: "none",
          hideFromSearchEngines: true,
          pluginInstanceId: this.pluginInstanceId,
          requestEmailConfirmation: !!this.options.confirmEmails
        }
      }
    });

    const rawOrigins = this.options.expectedOrigin;
    const originList = Array.isArray(rawOrigins) ? rawOrigins : [rawOrigins];
    if (!rawOrigins || originList.length === 0 || originList.some(o => !o)) {
      throw new Error(
        'EmailPasswordReset: expectedOrigin is required. Set it to the admin panel origin(s) ' +
        '(e.g. "https://admin.example.com") so reset links can only point to a trusted host.'
      );
    }
    for (const origin of originList) {
      try {
        if (new URL(origin).origin === 'null') {
          console.error(`OpenSignup: expectedOrigin "${origin}" is ignored, it has to start with http:// or https://`);
        }
      } catch {
        throw new Error(`EmailPasswordReset: expectedOrigin "${origin}" is not a valid absolute URL/origin.`);
      }
    }
  }

  getAllowedOrigins(): string[] {
    const rawOrigins = this.options.expectedOrigin;
    const originList = Array.isArray(rawOrigins) ? rawOrigins : [rawOrigins];
    return originList.map(o => new URL(o).origin).filter(o => o !== 'null');
  }

  normalizeUsername(email: string): string {
    if (this.adminforth.config.auth.usernameField !== this.emailField.name) {
      return email;
    }

    const normalize = (this.emailField as AdminForthResourceColumn & { normalize?: (value: any) => any }).normalize;
    return normalize ? normalize(email) : email;
  }
  
  validateConfigAfterDiscover(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    if (this.options.confirmEmails) {
      this.options.confirmEmails.adapter.validate();
    }


    if(this.options.confirmEmails){
      const emailConfirmedColumn = this.resourceConfig.columns.find(f => f.name === this.options.confirmEmails.emailConfirmedField);
      if (emailConfirmedColumn.type !== AdminForthDataTypes.BOOLEAN) {
        throw new Error(`Field ${this.emailConfirmedField.name} must be of type boolean`);
      }
    }
  }

  instanceUniqueRepresentation(pluginOptions: any) : string {
    // optional method to return unique string representation of plugin instance. 
    // Needed if plugin can have multiple instances on one resource 
    return `single`;
  }

  async doLogin(email: string, response: any, extra: HttpExtra): Promise<{ error?: string; allowedLogin: boolean; redirectTo?: string; }> {
    const username = this.normalizeUsername(email);
    const userRecord = await this.adminforth.resource(this.authResource.resourceId).get(Filters.EQ(this.emailField.name, username));
    const adminUser = { 
      dbUser: userRecord,
      pk: userRecord[this.authResource.columns.find((col) => col.primaryKey).name], 
      username,
    };
    const toReturn = { allowedLogin: true, error: '' };

    await this.adminforth.restApi.processLoginCallbacks(adminUser, toReturn, response, extra);
    if (toReturn.allowedLogin) {
      await this.adminforth.auth.setAuthCookie({
        response,
        username,
        pk: userRecord[
          this.authResource.columns.find((col) => col.primaryKey).name
        ],
        extra,
      });
    }

    return toReturn;
  }


  setupEndpoints(server: IHttpServer) {

    server.endpoint({
      method: 'GET',
      path: `/plugin/${this.pluginInstanceId}/password-constraints`,
      agent: {
        onlyReadsData: true,
        callsExternalServices: false,
      },
      noAuth: true,
      handler: async ({tr}) => {
        if (!this.passwordField) {
          throw new Error(`passwordField is not defined in plugin options`);
        }
        const objectToReturn: any = {};

        if (this.passwordField.minLength) {
          objectToReturn.minLength = this.passwordField.minLength;
        }
        if (this.passwordField.maxLength) {
          objectToReturn.maxLength = this.passwordField.maxLength;
        }
        if (this.passwordField.validation) {
          objectToReturn.validation = await Promise.all(
            this.passwordField.validation.map(async ({ regExp, message }) => ({ regExp, message: await tr(message, 'opensignup') }))
          );
        }
        return objectToReturn;
      }
    });
    
    server.endpoint({
      method: 'POST',
      path: `/plugin/${this.pluginInstanceId}/complete-verified-signup`,
      agent: { hiddenFromAgents: true },
      noAuth: true,
      request_schema: completeVerifiedSignupBodySchema,
      handler: async ({ body, response, headers, query, cookies, tr, requestUrl }) => {
        const data = body as z.infer<typeof completeVerifiedSignupBodySchema>;
        const { token, password } = data;
        if (!token) {
          return { error: await tr('Invalid token', 'opensignup'), ok: false };
        }
        const decoded = await this.adminforth.auth.verify(token, 'tempVerifyEmailToken', false);
        if (!decoded || !decoded.email) {
          return { error: await tr('Invalid token', 'opensignup'), ok: false };
        }
        const email = this.normalizeUsername(decoded.email);

        if(!password) {
          return { error: await tr('Password is required', 'opensignup'), ok: false };
        }
        const userRecord = await this.adminforth.resource(this.authResource.resourceId).get(Filters.EQ(this.emailField.name, email));
        // the email lookup may collate a lookalike spelling to another row, so the stored address must match the token
        if (!userRecord || String(userRecord[this.emailField.name]).trim().toLowerCase() !== email.trim().toLowerCase()) {
          return { error: await tr('User not found', 'opensignup'), ok: false };
        }

        if (userRecord[this.options.confirmEmails.emailConfirmedField]) {
          return { error: await tr('Email already confirmed', 'opensignup'), ok: false };
        }

        await this.adminforth.resource(this.authResource.resourceId).update(userRecord[this.authResource.columns.find((col) => col.primaryKey).name], {
          [this.options.confirmEmails.emailConfirmedField]: true,
          [this.options.passwordHashField]: await AdminForth.Utils.generatePasswordHash(password),
        });
        return await this.doLogin(email, response, { body, headers, query, cookies, requestUrl, response });
      }
    });

    server.endpoint({
      method: 'POST',
      path: `/plugin/${this.pluginInstanceId}/signup`,
      agent: { hiddenFromAgents: true },
      noAuth: true,
      request_schema: signupBodySchema,
      handler: async ({ body, response, headers, query, cookies, tr, requestUrl }) => {
        const data = body as z.infer<typeof signupBodySchema>;
        const { email, url, password } = data;
        if (!email || typeof email !== 'string') {
          return { error: await tr('Email is required', 'opensignup'), ok: false };
        }
        const normalizedEmail = this.normalizeUsername(email);
        if (!this.options.confirmEmails && !password) {
          return { error: await tr('Password is required', 'opensignup'), ok: false };
        }
        // otherwise anyone could set a password for an email they don't own; it is set by complete-verified-signup
        if (this.options.confirmEmails && password) {
          return { error: await tr('Password is set after email confirmation', 'opensignup'), ok: false };
        }

        let resetLink: string;
        try {
          const parsedUrl = new URL(url);
          if (!this.getAllowedOrigins().includes(parsedUrl.origin)) {
            return { error: 'Invalid reset url', ok: false };
          }
          parsedUrl.hash = '';
          parsedUrl.search = '';
          resetLink = parsedUrl.toString();
        } catch {
          return { error: 'Invalid reset url', ok: false };
        }

        const extra = { body, headers, query, cookies, requestUrl: url };
        // validate email
        if (this.emailField.validation) {
          for (const { regExp, message } of this.emailField.validation) {
            if (!new RegExp(regExp).test(normalizedEmail)) {
              return { error: await tr(message, 'opensignup'), ok: false };
            }
          }
        }
        if (this.options.confirmEmails && /[\s,;<>()"]|@.*@/.test(String(normalizedEmail).trim())) {
          return { error: await tr('Invalid email address', 'opensignup'), ok: false };
        }
        // validate password
        if (!this.options.confirmEmails) {
          if (password.length < this.passwordField.minLength) {
            return { 
              error: await tr(`Password must be at least ${this.passwordField.minLength} characters long`, 'opensignup'),
              ok: false 
            };
          }
          if (password.length > this.passwordField.maxLength) {
            return { 
              error: await tr(`Password must be at most ${this.passwordField.maxLength} characters long`, 'opensignup'),
              ok: false 
            };
          }
          if (this.passwordField.validation) {
            for (const { regExp, message } of this.passwordField.validation) {
              if (!new RegExp(regExp).test(password)) {
                return { error: await tr(message, 'opensignup'), ok: false };
              }
            }
          }
        }
        
        // first check again if email already exists
        const existingUser = await this.adminforth.resource(this.authResource.resourceId).get(Filters.EQ(this.emailField.name, normalizedEmail));
        // the email lookup may collate a lookalike spelling to another row, which this signup must not reuse
        if (existingUser && String(existingUser[this.emailField.name]).trim().toLowerCase() !== String(normalizedEmail).trim().toLowerCase()) {
          return { error: await tr(`Email already exists`, 'opensignup'), ok: false };
        }
        if ((!this.options.confirmEmails && existingUser) || (this.options.confirmEmails && existingUser?.[this.emailConfirmedField.name])) {
          return { error: await tr(`Email already exists`, 'opensignup'), ok: false };
        }

        // create user
        if (!existingUser) {
          let recordToCreate = {
            ...(this.options.defaultFieldValues || {}),
            ...(this.options.confirmEmails ? { [this.options.confirmEmails.emailConfirmedField]: false } : {}),  
            [this.emailField.name]: normalizedEmail,
            // no password until the email is confirmed; an empty hash is saved as NULL and breaks a NOT NULL column
            [this.options.passwordHashField]: await AdminForth.Utils.generatePasswordHash(password || randomUUID()),
          };

          if (this.options.hooks?.beforeUserSave) {
            const hook = this.options.hooks.beforeUserSave;
            const resp = await hook({ 
              resource: this.authResource,
              record: recordToCreate,
              adminforth: this.adminforth,
              extra,
            });

            if (!resp || (!resp.ok && !resp.error)) {
              throw new Error(`Hook beforeUserSave must return object with {ok: true} or { error: 'Error' } `);
            }
            if (resp.error) {
              return { error: resp.error };
            }
            recordToCreate = resp.record || recordToCreate;
          }

          const created = await this.adminforth.resource(this.authResource.resourceId).create(recordToCreate);
          if (!created.ok) {
            return { error: created.error, ok: false };
          }

          if (this.options.hooks?.afterUserSave) {
            const hook = this.options.hooks.afterUserSave;
            const resp = await hook({ 
              resource: this.authResource,
              record: { ...created, ...created.createdRecord },
              adminforth: this.adminforth,
              extra,
            });

            if (!resp || (!resp.ok && !resp.error)) {
              throw new Error(`Hook afterUserSave must return object with {ok: true} or { error: 'Error' } `);
            }
            if (resp.error) {
              return { error: resp.error };
            }
          }
        }
        
        if (!this.options.confirmEmails) {
          const resp = await this.doLogin(email, response, { body, headers, query, cookies, requestUrl, response });
          return resp;
        }

        // send confirmation email

        const brandName = this.adminforth.config.customization.brandName;
        const brandNameHtml = String(brandName).replace(/&/g, '&amp;').replace(/</g, '&lt;');

        const verifyToken = this.adminforth.auth.issueJWT({ email: normalizedEmail, issuer: brandName }, 'tempVerifyEmailToken', '2h');
        process.env.HEAVY_DEBUG && console.log('🐛Sending reset tok to', verifyToken);
        const emailText = await tr(`
                  Dear user,
                  Welcome to {brandName}! 
                  
                  To confirm your email, click the link below:\n\n

                  {resetLink}?token={verifyToken}\n\n

                  If you didn't request this, please ignore this email.\n\n
                  Link is valid for 2 hours.\n\n

                  Thanks,
                  The {brandName} Team
                                    
                `, 'opensignup', { brandName, resetLink, verifyToken }
        );

        const emailData = {
          greeting: await tr('Dear user,', 'opensignup'),
          welcome: await tr('Welcome to {brandName}!', 'opensignup', { brandName: brandNameHtml }),
          instruction: await tr('To confirm your email, click the link below:', 'opensignup'),
          linkText: await tr('Confirm email', 'opensignup'),
          disclaimer: await tr('If you didn\'t request this, please ignore this email.', 'opensignup'),
          validity: await tr('Link is valid for 2 hours.', 'opensignup'),
          thanks: await tr('Thanks,', 'opensignup'),
          team: await tr('The {brandName} Team', 'opensignup', { brandName: brandNameHtml }),
        };
          
        const emailHtml = `
          <html>
            <head></head>
            <body>
              <p>${emailData.greeting}</p>
              <p>${emailData.welcome}</p>
              <p>${emailData.instruction}</p>
              <a href="${resetLink}?token=${verifyToken}">${emailData.linkText}</a>
              <p>${emailData.disclaimer}</p>
              <p>${emailData.validity}</p>
              <p>${emailData.thanks}</p>
              <p>${emailData.team}</p>
            </body>
          </html>
        `;
        const emailSubject = await tr(`Signup request at {brandName}`, 'opensignup', { brandName });

        // send email with AWS SES this.options.providerOptions.AWS_SES
        Promise.resolve()
          .then(() => this.options.confirmEmails.adapter.sendEmail(this.options.confirmEmails.sendFrom, normalizedEmail, emailText, emailHtml, emailSubject))
          .then((result) => { if (result?.error) throw result.error; })
          .catch((error) => console.error('Failed to send signup confirmation email:', error));

        return { ok: true };
      }
    });

   

  }

}
