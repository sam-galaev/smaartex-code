#!/usr/bin/env python3
import getpass,json,subprocess,sys
role='admin' if '--admin' in sys.argv else 'user'
username=input('Username [admin]: ' if role=='admin' else 'Username: ').strip() or ('admin' if role=='admin' else '')
password=getpass.getpass('Password (12+ chars, letters and numbers/symbols): ')
if password!=getpass.getpass('Confirm password: '):sys.exit('Passwords do not match')
subprocess.run(['docker','compose','--project-directory','/opt/smaartex-code/infra','-f','/opt/smaartex-code/infra/compose.yaml','exec','-T','control-plane','node','--import','tsx','scripts/admin-user.ts'],input=json.dumps({'username':username,'password':password,'role':role}),text=True,check=True)
